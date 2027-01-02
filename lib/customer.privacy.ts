import { strict as assert } from 'assert';
import { $stripe, stripeParseError, xor, unxor, normalizePhone, KngPaymentAddress } from './payments';
import Config, { nonEnumerableProperties } from './config';

const privacyCache = new (require('lru-cache').LRUCache)({ ttl: 1000 * 60 * 60 * 24, max: 2000 });
const inflight = new Map<string, Promise<CustomerPrivacy>>();
const cacheGeneration = new Map<string, number>();

function bumpGeneration(stripeId: string) {
  cacheGeneration.set(stripeId, (cacheGeneration.get(stripeId) || 0) + 1);
  inflight.delete(stripeId);
}

const ADDR_SEQ = 'addr_seq';
const ADDR_PRIMARY = 'addr_primary';
const META_LIMIT = 500;
const DEFAULT_BATCH_CONCURRENCY = 6;
const MAX_BATCH_CONCURRENCY = 20;

// FIXME(security): fname, lname and each addr-N value store personal data in Stripe metadata.
// Stripe asks not to put PII in metadata: the Dashboard, exports, support tools and any
// holder of the secret key read it in clear, a metadata value is limited to 500 characters,
// and metadata is copied into webhook payloads. Billing belongs on Customer.address,
// exposed as billing. Delivery addresses stay in metadata until they have a store
// whose keys we control.

export type PrivacyMode = 'cached' | 'load' | 'fresh';

export interface PrivacyBatchOptions {
  mode?: PrivacyMode;
  concurrency?: number;
}

export interface PrivacyBatchEntry {
  status: 'ok' | 'miss' | 'deleted' | 'error';
  privacy?: CustomerPrivacy;
  error?: any;
}

export interface PrivacyAddress extends KngPaymentAddress {
  primary?: boolean;
}

function stripeIdOf(id: string) {
  if (!id) throw new Error('Missing customer id');
  return id.indexOf('cus_') > -1 ? id : unxor(id);
}

function publicIdOf(stripeId: string) {
  return xor(stripeId);
}

function cacheKeys(id: string) {
  const stripeId = stripeIdOf(id);
  return [stripeId, publicIdOf(stripeId)];
}

//
// strict=false is for payment paths, where an unreadable address must not block the customer
export function parseAddressBook(metadata: Record<string, string>, { strict = true }: { strict?: boolean } = {}): PrivacyAddress[] {
  const keys = Object.keys(metadata || {}).filter(isAddressKey).sort((a, b) => {
    return addressNumber(a) - addressNumber(b);
  });
  const primary = metadata && metadata[ADDR_PRIMARY];
  const addresses: PrivacyAddress[] = [];
  for (const key of keys) {
    const raw = metadata[key];
    if (raw == null || raw === '') continue;
    let parsed: PrivacyAddress | null;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      parsed = null;
    }
    if (!parsed || typeof parsed !== 'object') {
      if (!strict) continue;
      throw new Error('Address metadata is unreadable');
    }
    parsed.id = parsed.id || key;
    parsed.primary = primary ? parsed.id === primary : addresses.length === 0;
    addresses.push(parsed);
  }
  if (addresses.length && !addresses.some(a => a.primary)) {
    addresses[0].primary = true;
  }
  return addresses;
}

export function isAddressKey(key: string) {
  return /^addr-\d+$/.test(key);
}

export function isAddressBookKey(key: string) {
  return isAddressKey(key) || key === ADDR_SEQ || key === ADDR_PRIMARY;
}

export function addressBookMetadata(metadata: Record<string, string>) {
  const book: Record<string, string> = {};
  Object.keys(metadata || {}).filter(isAddressBookKey).forEach(key => {
    book[key] = metadata[key];
  });
  return book;
}

function addressNumber(key: string) {
  return parseInt(String(key).slice(5), 10) || 0;
}

//
// ids keep the historical Customer format: 'addr-' + n + '1' gives addr-01, addr-11, addr-21...
// addr_seq only grows, so a removed id is never given to a new address
function addressSeqFloor(metadata: Record<string, string>) {
  const keys = Object.keys(metadata || {}).filter(isAddressKey);
  let n = Math.max(parseInt((metadata && metadata[ADDR_SEQ]) || '0', 10) || 0, keys.length);
  for (const key of keys) {
    const legacy = /^addr-(\d+)1$/.exec(key);
    if (legacy) n = Math.max(n, parseInt(legacy[1], 10) + 1);
  }
  return n;
}

function nextAddressId(metadata: Record<string, string>) {
  let n = addressSeqFloor(metadata);
  let id = 'addr-' + n + '1';
  while (metadata && metadata[id]) {
    n += 1;
    id = 'addr-' + n + '1';
  }
  return { seq: n + 1, id };
}

function encodeAddress(address: PrivacyAddress) {
  const payload = JSON.stringify(address);
  if (payload.length > META_LIMIT) {
    throw new Error('Address metadata is too long');
  }
  return payload;
}

function parseError(err) {
  const error = stripeParseError(err);
  Config.option('debug') && console.log('privacy error', error && error.code);
  return error;
}

export class CustomerPrivacy {
  private _id: string;
  private _email: string;
  private _phone: string;
  private _fname: string;
  private _lname: string;
  private _uid: string;
  private _addresses: PrivacyAddress[];
  private _billing: any;
  private _metadata: Record<string, string>;

  private constructor(stripe: any, { strict = true, cache = true }: { strict?: boolean; cache?: boolean } = {}) {
    assert(stripe && stripe.id);
    this._id = stripe.id;
    this._email = stripe.email || '';
    this._phone = stripe.phone || '';
    this._fname = (stripe.metadata && stripe.metadata.fname) || '';
    this._lname = (stripe.metadata && stripe.metadata.lname) || '';
    this._uid = (stripe.metadata && stripe.metadata.uid) || '';
    this._billing = stripe.address || null;
    this._metadata = {};
    this._addresses = [];
    nonEnumerableProperties(this);
    if (strict) {
      this._metadata = stripe.metadata || {};
      this._addresses = parseAddressBook(this._metadata);
      if (cache) this.store();
    } else {
      this.applyMetadata(stripe.metadata || {});
    }
  }

  //
  // an unreadable book is never cached, so reads keep failing until it is repaired
  private applyMetadata(metadata: Record<string, string>) {
    this._metadata = metadata;
    try {
      this._addresses = parseAddressBook(metadata);
      bumpGeneration(this._id);
      this.store();
    } catch (err) {
      this._addresses = parseAddressBook(metadata, { strict: false });
      CustomerPrivacy.clearCache(this._id);
    }
  }

  private store() {
    privacyCache.set(this._id, this);
    privacyCache.set(xor(this._id), this);
  }

  get id() {
    return xor(this._id);
  }

  get email() {
    return this._email;
  }

  get phone() {
    return this._phone;
  }

  get fname() {
    return this._fname;
  }

  get lname() {
    return this._lname;
  }

  get name() {
    return { givenName: this._fname, familyName: this._lname };
  }

  get uid() {
    return this._uid;
  }

  get addresses() {
    return this._addresses.slice();
  }

  get addressMetadata() {
    return addressBookMetadata(this._metadata);
  }

  get billing() {
    return this._billing;
  }

  static cached(id: string) {
    if (!id) return undefined;
    try {
      for (const key of cacheKeys(id)) {
        const hit = privacyCache.get(key);
        if (hit) return hit;
      }
    } catch (err) {
      return undefined;
    }
    return undefined;
  }

  static clearCache(id: string) {
    if (!id) return;
    try {
      const stripeId = stripeIdOf(id);
      bumpGeneration(stripeId);
      for (const key of cacheKeys(stripeId)) privacyCache.delete(key);
    } catch (err) {
      privacyCache.delete(id);
      inflight.delete(id);
    }
  }

  static async create(email: string, fname: string, lname: string, phone: string, uid: string) {
    assert(email);
    assert(fname);
    assert(lname);
    assert(uid);
    try {
      const stripe = await $stripe.customers.create({
        description: fname + ' ' + lname + ' id:' + uid,
        email,
        name: fname + ' ' + lname,
        phone: phone ? normalizePhone(phone) : undefined,
        metadata: { uid: String(uid), fname, lname, kng_balance: '0', [ADDR_SEQ]: '0' }
      });
      return new CustomerPrivacy(stripe);
    } catch (err) {
      throw parseError(err);
    }
  }

  private static async fetchOne(stripeId: string, { coalesce = true }: { coalesce?: boolean } = {}) {
    if (coalesce) {
      const pending = inflight.get(stripeId);
      if (pending) return pending;
    } else {
      bumpGeneration(stripeId);
    }
    const gen = cacheGeneration.get(stripeId) || 0;
    const task = (async () => {
      try {
        const stripe = await $stripe.customers.retrieve(stripeId) as any;
        if (stripe.deleted) {
          CustomerPrivacy.clearCache(stripeId);
          const err: any = new Error('Ce compte client a été définitivement supprimé');
          err.code = 'customer_deleted';
          throw err;
        }
        const stale = (cacheGeneration.get(stripeId) || 0) !== gen;
        return new CustomerPrivacy(stripe, { cache: !stale });
      } catch (err) {
        if (err && err.code === 'customer_deleted') throw err;
        throw parseError(err);
      } finally {
        if (coalesce && inflight.get(stripeId) === task) {
          inflight.delete(stripeId);
        }
      }
    })();
    if (coalesce) {
      inflight.set(stripeId, task);
    }
    return task;
  }

  static async get(id: string, { mode = 'load' }: { mode?: PrivacyMode } = {}) {
    if (mode === 'cached') {
      return CustomerPrivacy.cached(id);
    }
    if (mode !== 'fresh') {
      const hit = CustomerPrivacy.cached(id);
      if (hit) return hit;
    }
    try {
      const stripeId = stripeIdOf(id);
      return await CustomerPrivacy.fetchOne(stripeId, { coalesce: mode !== 'fresh' });
    } catch (err) {
      if (err && err.code === 'customer_deleted') throw err;
      throw parseError(err);
    }
  }

  static async getMany(
    ids: string[],
    { mode = 'load', concurrency = DEFAULT_BATCH_CONCURRENCY }: PrivacyBatchOptions = {}
  ): Promise<Map<string, PrivacyBatchEntry>> {
    const results = new Map<string, PrivacyBatchEntry>();
    if (!Array.isArray(ids) || !ids.length) {
      return results;
    }

    const byStripeId = new Map<string, string[]>();
    for (const rawId of ids) {
      if (!rawId) continue;
      if (results.has(rawId)) continue;

      let stripeId: string;
      try {
        stripeId = stripeIdOf(rawId);
      } catch (err) {
        results.set(rawId, { status: 'error', error: err });
        continue;
      }

      if (mode !== 'fresh') {
        const hit = CustomerPrivacy.cached(stripeId);
        if (hit) {
          results.set(rawId, { status: 'ok', privacy: hit });
          continue;
        }
        if (mode === 'cached') {
          results.set(rawId, { status: 'miss' });
          continue;
        }
      }

      const group = byStripeId.get(stripeId);
      if (group) {
        if (group.indexOf(rawId) === -1) group.push(rawId);
      } else {
        byStripeId.set(stripeId, [rawId]);
      }
    }

    const queue = Array.from(byStripeId.keys());
    if (!queue.length) {
      return results;
    }

    const limit = Math.max(1, Math.min(MAX_BATCH_CONCURRENCY, Math.floor(concurrency) || DEFAULT_BATCH_CONCURRENCY));
    const workerCount = Math.min(limit, queue.length);
    let cursor = 0;

    const worker = async () => {
      while (cursor < queue.length) {
        const stripeId = queue[cursor++];
        const aliases = byStripeId.get(stripeId) || [];
        let entry: PrivacyBatchEntry;
        if (mode !== 'fresh') {
          const hit = CustomerPrivacy.cached(stripeId);
          if (hit) {
            entry = { status: 'ok', privacy: hit };
            for (const alias of aliases) {
              results.set(alias, entry);
            }
            continue;
          }
        }
        try {
          const privacy = await CustomerPrivacy.fetchOne(stripeId, { coalesce: mode !== 'fresh' });
          entry = { status: 'ok', privacy };
        } catch (err) {
          if (err && err.code === 'customer_deleted') {
            entry = { status: 'deleted', error: err };
          } else {
            entry = { status: 'error', error: err };
          }
        }
        for (const alias of aliases) {
          results.set(alias, entry);
        }
      }
    };

    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    return results;
  }

  //
  // fresh instance for address writes, readable even when one address is not
  static async edit(id: string) {
    try {
      const stripe = await $stripe.customers.retrieve(stripeIdOf(id)) as any;
      if (stripe.deleted) {
        CustomerPrivacy.clearCache(id);
        throw new Error('Ce compte client a été définitivement supprimé');
      }
      return new CustomerPrivacy(stripe, { strict: false });
    } catch (err) {
      throw parseError(err);
    }
  }

  private async retrieveFresh() {
    const stripe = await $stripe.customers.retrieve(this._id) as any;
    if (stripe.deleted) {
      CustomerPrivacy.clearCache(this._id);
      throw new Error('Ce compte client a été définitivement supprimé');
    }
    this._email = stripe.email || '';
    this._phone = stripe.phone || '';
    this._fname = (stripe.metadata && stripe.metadata.fname) || '';
    this._lname = (stripe.metadata && stripe.metadata.lname) || '';
    this._billing = stripe.address || null;
    this.applyMetadata(stripe.metadata || {});
    return stripe;
  }

  private async patchMetadata(patch: Record<string, string | null>) {
    const metadata: Record<string, string> = {};
    Object.keys(patch).forEach(key => {
      metadata[key] = patch[key] == null ? '' : String(patch[key]);
    });
    const stripe = await $stripe.customers.update(this._id, { metadata });
    this.applyMetadata(stripe.metadata || {});
    return this;
  }

  async addressAdd(address: PrivacyAddress) {
    await this.retrieveFresh();
    const next = nextAddressId(this._metadata);
    const id = next.id;
    const currentPrimary = this._addresses.find(a => a.primary);
    const stored: PrivacyAddress = Object.assign({}, address, {
      id,
      phone: address.phone ? normalizePhone(address.phone) : address.phone,
      primary: this._addresses.length === 0
    });
    const patch: Record<string, string> = {
      [ADDR_SEQ]: String(next.seq),
      [id]: encodeAddress(stored)
    };
    if (this._addresses.length === 0) {
      patch[ADDR_PRIMARY] = id;
    } else if (!this._metadata[ADDR_PRIMARY] && currentPrimary) {
      patch[ADDR_PRIMARY] = currentPrimary.id;
    }
    await this.patchMetadata(patch);
    return Object.assign({}, stored);
  }

  async addressUpdate(address: PrivacyAddress) {
    assert(address && address.id);
    if (!isAddressKey(address.id)) {
      throw new Error('Unknown address');
    }
    await this.retrieveFresh();
    if (!this._metadata[address.id]) {
      throw new Error('Unknown address');
    }
    const current = this._addresses.find(a => a.id === address.id);
    const phone = address.phone != null && address.phone !== ''
      ? normalizePhone(address.phone)
      : (current && current.phone);
    const stored: PrivacyAddress = Object.assign({}, current, address, {
      id: address.id,
      phone
    });
    await this.patchMetadata({ [address.id]: encodeAddress(stored) });
    return Object.assign({}, stored);
  }

  async addressRemove(address: { id: string }) {
    assert(address && address.id);
    if (!isAddressKey(address.id)) {
      throw new Error('Unknown address');
    }
    await this.retrieveFresh();
    if (!this._metadata[address.id]) {
      throw new Error('Unknown address');
    }
    const patch: Record<string, string | null> = {
      [address.id]: null,
      [ADDR_SEQ]: String(addressSeqFloor(this._metadata))
    };
    if (this._metadata[ADDR_PRIMARY] === address.id) {
      const remaining = this._addresses.filter(a => a.id !== address.id);
      patch[ADDR_PRIMARY] = remaining[0] ? remaining[0].id : '';
    }
    await this.patchMetadata(patch);
    return this;
  }

  async addressPromote(id: string) {
    assert(id);
    if (!isAddressKey(id)) {
      throw new Error('Unknown address');
    }
    await this.retrieveFresh();
    if (!this._addresses.find(a => a.id === id)) {
      throw new Error('Unknown address');
    }
    await this.patchMetadata({ [ADDR_PRIMARY]: id });
    return this;
  }

  async updateBilling(address: any) {
    const stripe = await $stripe.customers.update(this._id, { address });
    this._billing = stripe.address || null;
    this.applyMetadata(stripe.metadata || this._metadata);
    return this._billing;
  }

  async updateProfile(profile: { email?: string; phone?: string; fname?: string; lname?: string }) {
    await this.retrieveFresh();
    const update: any = { metadata: {} };
    if (profile.email) update.email = profile.email;
    if (profile.phone) update.phone = normalizePhone(profile.phone);
    if (profile.fname) update.metadata.fname = profile.fname;
    if (profile.lname) update.metadata.lname = profile.lname;
    if (profile.fname || profile.lname) {
      update.name = (profile.fname || this._fname) + ' ' + (profile.lname || this._lname);
    }
    const stripe = await $stripe.customers.update(this._id, update);
    this._email = stripe.email || this._email;
    this._phone = stripe.phone || this._phone;
    this.applyMetadata(stripe.metadata || this._metadata);
    this._fname = this._metadata.fname || this._fname;
    this._lname = this._metadata.lname || this._lname;
    return this;
  }
}

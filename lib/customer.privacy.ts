import { strict as assert } from 'assert';
import { $stripe, stripeParseError, xor, unxor, normalizePhone, KngPaymentAddress } from './payments';
import Config from './config';

const privacyCache = new (require('lru-cache').LRUCache)({ ttl: 1000 * 60 * 60 * 24, max: 2000 });

const ADDR_SEQ = 'addr_seq';
const ADDR_PRIMARY = 'addr_primary';
const META_LIMIT = 500;

export type PrivacyMode = 'cached' | 'load' | 'fresh';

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

function parseAddresses(metadata: Record<string, string>): PrivacyAddress[] {
  const keys = Object.keys(metadata || {}).filter(k => /^addr-\d+$/.test(k)).sort((a, b) => {
    return parseInt(a.slice(5), 10) - parseInt(b.slice(5), 10);
  });
  const primary = metadata && metadata[ADDR_PRIMARY];
  const addresses: PrivacyAddress[] = [];
  for (const key of keys) {
    const raw = metadata[key];
    if (raw == null || raw === '') continue;
    let parsed: PrivacyAddress;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error('Address metadata is unreadable');
    }
    if (!parsed || typeof parsed !== 'object') {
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
  private _address: any;
  private _shipping: any;
  private _metadata: Record<string, string>;

  private constructor(stripe: any) {
    assert(stripe && stripe.id);
    this._id = stripe.id;
    this._email = stripe.email || '';
    this._phone = stripe.phone || '';
    this._fname = (stripe.metadata && stripe.metadata.fname) || '';
    this._lname = (stripe.metadata && stripe.metadata.lname) || '';
    this._uid = (stripe.metadata && stripe.metadata.uid) || '';
    this._metadata = stripe.metadata || {};
    this._addresses = parseAddresses(this._metadata);
    this._address = stripe.address || null;
    this._shipping = stripe.shipping || null;
    this.store();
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

  get address() {
    return this._address;
  }

  get shipping() {
    return this._shipping;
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
      for (const key of cacheKeys(id)) privacyCache.delete(key);
    } catch (err) {
      privacyCache.delete(id);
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

  static async get(id: string, { mode = 'load' }: { mode?: PrivacyMode } = {}) {
    if (mode === 'cached') {
      return CustomerPrivacy.cached(id);
    }
    if (mode !== 'fresh') {
      const hit = CustomerPrivacy.cached(id);
      if (hit) return hit;
    }
    try {
      const stripe = await $stripe.customers.retrieve(stripeIdOf(id)) as any;
      if (stripe.deleted) {
        throw new Error('Ce compte client a été définitivement supprimé');
      }
      return new CustomerPrivacy(stripe);
    } catch (err) {
      throw parseError(err);
    }
  }

  private async retrieveFresh() {
    const stripe = await $stripe.customers.retrieve(this._id) as any;
    this._metadata = stripe.metadata || {};
    this._email = stripe.email || '';
    this._phone = stripe.phone || '';
    this._fname = this._metadata.fname || '';
    this._lname = this._metadata.lname || '';
    this._addresses = parseAddresses(this._metadata);
    this._address = stripe.address || null;
    this._shipping = stripe.shipping || null;
    this.store();
    return stripe;
  }

  private async patchMetadata(patch: Record<string, string | null>) {
    const metadata: Record<string, string> = {};
    Object.keys(patch).forEach(key => {
      metadata[key] = patch[key] == null ? '' : String(patch[key]);
    });
    const stripe = await $stripe.customers.update(this._id, { metadata });
    this._metadata = stripe.metadata || {};
    this._addresses = parseAddresses(this._metadata);
    this.store();
    return this;
  }

  async addressAdd(address: PrivacyAddress) {
    await this.retrieveFresh();
    const seq = parseInt(this._metadata[ADDR_SEQ] || '0', 10) + 1;
    const id = 'addr-' + seq;
    const stored: PrivacyAddress = Object.assign({}, address, {
      id,
      phone: address.phone ? normalizePhone(address.phone) : address.phone,
      primary: this._addresses.length === 0
    });
    const patch: Record<string, string> = {
      [ADDR_SEQ]: String(seq),
      [id]: encodeAddress(stored)
    };
    if (!this._metadata[ADDR_PRIMARY] || this._addresses.length === 0) {
      patch[ADDR_PRIMARY] = id;
    }
    await this.patchMetadata(patch);
    return Object.assign({}, stored);
  }

  async addressUpdate(address: PrivacyAddress) {
    assert(address && address.id);
    await this.retrieveFresh();
    if (!this._metadata[address.id]) {
      throw new Error('Unknown address');
    }
    const current = this._addresses.find(a => a.id === address.id);
    const stored: PrivacyAddress = Object.assign({}, current, address, {
      id: address.id,
      phone: address.phone ? normalizePhone(address.phone) : address.phone
    });
    await this.patchMetadata({ [address.id]: encodeAddress(stored) });
    return Object.assign({}, stored);
  }

  async addressRemove(address: { id: string }) {
    assert(address && address.id);
    await this.retrieveFresh();
    const patch: Record<string, string | null> = { [address.id]: null };
    if (this._metadata[ADDR_PRIMARY] === address.id) {
      const remaining = this._addresses.filter(a => a.id !== address.id);
      patch[ADDR_PRIMARY] = remaining[0] ? remaining[0].id : '';
    }
    await this.patchMetadata(patch);
    return this;
  }

  async addressPromote(id: string) {
    assert(id);
    await this.retrieveFresh();
    if (!this._addresses.find(a => a.id === id)) {
      throw new Error('Unknown address');
    }
    await this.patchMetadata({ [ADDR_PRIMARY]: id });
    this._addresses = this._addresses.map(a => Object.assign({}, a, { primary: a.id === id }));
    this.store();
    return this;
  }

  async updateBilling(address: any) {
    const stripe = await $stripe.customers.update(this._id, { address });
    this._address = stripe.address || null;
    this.store();
    return this._address;
  }

  async updateShipping(shipping: any) {
    const stripe = await $stripe.customers.update(this._id, { shipping });
    this._shipping = stripe.shipping || null;
    this.store();
    return this._shipping;
  }

  async updateProfile(profile: { email?: string; phone?: string; fname?: string; lname?: string }) {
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
    this._metadata = stripe.metadata || this._metadata;
    this._fname = this._metadata.fname || this._fname;
    this._lname = this._metadata.lname || this._lname;
    this.store();
    return this;
  }
}

/**
 * CustomerPrivacy cache: miss, fresh, concurrent wallet metadata.
 */

const config = require("../dist/config").default;
const options = require('../config-test');
config.configure(options.payment);

const should = require('should');
const { Customer, CustomerPrivacy, $stripe, unxor } = require('../dist');

describe('customer.privacy.cache', function() {
  this.timeout(20000);

  const created = [];

  after(async function() {
    for (const id of created) {
      try { await $stripe.customers.del(unxor(id)); } catch (err) { /* cleanup */ }
    }
  });

  it('cached miss is not an empty address book', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.cache.miss@example.test',
      'Alan',
      'Turing',
      '+41792220000',
      '900011'
    );
    created.push(privacy.id);
    await privacy.addressAdd({
      name: 'Home',
      note: '',
      floor: '1',
      streetAddress: 'rue cache 1',
      region: 'Genève',
      postalCode: '1201',
      phone: '+41792220001',
      lat: 46.2,
      lng: 6.14
    });

    CustomerPrivacy.clearCache(privacy.id);
    const miss = CustomerPrivacy.cached(privacy.id);
    should.not.exist(miss);
    (miss === undefined || miss === null).should.equal(true);
    if (miss && Array.isArray(miss.addresses)) {
      throw new Error('cached miss must not look like addresses: []');
    }
  });

  it('fresh ignores the Customer 24h cache', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.cache.fresh@example.test',
      'Katherine',
      'Johnson',
      '+41793330000',
      '900012'
    );
    created.push(privacy.id);

    const first = await privacy.addressAdd({
      name: 'One',
      note: '',
      floor: '0',
      streetAddress: 'rue fresh 1',
      region: 'Genève',
      postalCode: '1202',
      phone: '+41793330001',
      lat: 46.21,
      lng: 6.15
    });

    const stale = await Customer.get(privacy.id);
    stale.addresses.should.have.length(1);

    await $stripe.customers.update(unxor(privacy.id), {
      metadata: {
        [first.id]: JSON.stringify(Object.assign({}, first, { phone: '+41793330099' }))
      }
    });

    const cachedCustomer = await Customer.get(privacy.id);
    cachedCustomer.addresses[0].phone.should.equal('+41793330001');

    const fresh = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    fresh.addresses[0].phone.should.equal('+41793330099');
  });

  it('concurrent kng_balance write does not drop the address book', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.cache.balance@example.test',
      'Margaret',
      'Hamilton',
      '+41794440000',
      '900013'
    );
    created.push(privacy.id);

    const kept = await privacy.addressAdd({
      name: 'Keep',
      note: '',
      floor: '2',
      streetAddress: 'rue balance 1',
      region: 'Genève',
      postalCode: '1203',
      phone: '+41794440001',
      lat: 46.22,
      lng: 6.16
    });

    const customer = await Customer.get(privacy.id);
    await Promise.all([
      customer.updateCredit(7.25),
      privacy.addressAdd({
        name: 'Second',
        note: '',
        floor: '3',
        streetAddress: 'rue balance 2',
        region: 'Genève',
        postalCode: '1204',
        phone: '+41794440002',
        lat: 46.23,
        lng: 6.17
      })
    ]);

    CustomerPrivacy.clearCache(privacy.id);
    Customer.clearCache(privacy.id);

    const fresh = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    fresh.addresses.map(a => a.id).should.containEql(kept.id);
    fresh.addresses.length.should.equal(2);

    const paid = await Customer.get(privacy.id);
    paid.balance.should.equal(7.25);
    paid.addresses.length.should.equal(2);
  });

  it('fresh read of a deleted customer clears the cached profile', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.cache.deleted@example.test',
      'Frances',
      'Allen',
      '+41790002222',
      '900028'
    );
    created.push(privacy.id);

    await $stripe.customers.del(unxor(privacy.id));

    let failed = false;
    try {
      await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    } catch (err) {
      failed = true;
    }
    failed.should.equal(true);
    should.not.exist(CustomerPrivacy.cached(privacy.id));
  });
});

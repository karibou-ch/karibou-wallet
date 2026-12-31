/**
 * CustomerPrivacy address metadata errors and empty book.
 */

const config = require("../dist/config").default;
const options = require('../config-test');
config.configure(options.payment);

const should = require('should');
const { CustomerPrivacy, $stripe, unxor } = require('../dist');

describe('user.privacy.addresses', function() {
  this.timeout(20000);

  const created = [];

  after(async function() {
    for (const id of created) {
      try { await $stripe.customers.del(unxor(id)); } catch (err) { /* cleanup */ }
    }
  });

  it('unreadable address metadata throws instead of returning an empty book', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.addr.bad@example.test',
      'Edsger',
      'Dijkstra',
      '+41795550000',
      '900021'
    );
    created.push(privacy.id);

    await $stripe.customers.update(unxor(privacy.id), {
      metadata: { 'addr-1': '{not-json' }
    });
    CustomerPrivacy.clearCache(privacy.id);

    let failed = false;
    try {
      await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    } catch (err) {
      failed = true;
      should.exist(err);
    }
    failed.should.equal(true);
  });

  it('too long address metadata throws instead of returning an empty book', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.addr.long@example.test',
      'Barbara',
      'Liskov',
      '+41796660000',
      '900022'
    );
    created.push(privacy.id);

    let failed = false;
    try {
      await privacy.addressAdd({
        name: 'Long',
        note: 'x'.repeat(600),
        floor: '1',
        streetAddress: 'rue longue',
        region: 'Genève',
        postalCode: '1205',
        phone: '+41796660001',
        lat: 46.2,
        lng: 6.14
      });
    } catch (err) {
      failed = true;
      should.exist(err);
    }
    failed.should.equal(true);

    CustomerPrivacy.clearCache(privacy.id);
    const fresh = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    fresh.addresses.should.have.length(0);
  });

  it('removing the last address leaves a truly empty book after reread', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.addr.empty@example.test',
      'Donald',
      'Knuth',
      '+41797770000',
      '900023'
    );
    created.push(privacy.id);

    const only = await privacy.addressAdd({
      name: 'Only',
      note: '',
      floor: '1',
      streetAddress: 'rue seule',
      region: 'Genève',
      postalCode: '1206',
      phone: '+41797770001',
      lat: 46.2,
      lng: 6.14
    });
    await privacy.addressRemove({ id: only.id });

    CustomerPrivacy.clearCache(privacy.id);
    const fresh = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    should.exist(fresh);
    fresh.addresses.should.be.an.Array();
    fresh.addresses.should.have.length(0);
  });
});

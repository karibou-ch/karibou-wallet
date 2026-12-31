/**
 * CustomerPrivacy address metadata errors and empty book.
 */

const config = require("../dist/config").default;
const options = require('../config-test');
config.configure(options.payment);

const should = require('should');
const { CustomerPrivacy, Customer, $stripe, unxor } = require('../dist');

describe('customer.privacy.addresses', function() {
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

  it('adding an address keeps a legacy addr-01 book and its primary', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.addr.legacy@example.test',
      'Barbara',
      'Liskov',
      '+41798880000',
      '900024'
    );
    created.push(privacy.id);

    const stripeId = unxor(privacy.id);
    await $stripe.customers.update(stripeId, {
      metadata: {
        addr_seq: '',
        addr_primary: '',
        'addr-01': JSON.stringify({
          id: 'addr-01',
          name: 'Legacy',
          streetAddress: 'rue legacy 1',
          postalCode: '1201',
          phone: '+41798880001'
        })
      }
    });
    CustomerPrivacy.clearCache(privacy.id);

    const loaded = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    const added = await loaded.addressAdd({
      name: 'Next',
      note: '',
      floor: '2',
      streetAddress: 'rue next 2',
      region: 'Genève',
      postalCode: '1202',
      phone: '+41798880002',
      lat: 46.2,
      lng: 6.14
    });

    CustomerPrivacy.clearCache(privacy.id);
    const fresh = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    fresh.addresses.map(a => a.id).should.containEql('addr-01');
    fresh.addresses.should.have.length(2);
    added.id.should.not.equal('addr-01');
    fresh.addresses.find(a => a.id === 'addr-01').primary.should.equal(true);
    fresh.addresses.find(a => a.id === added.id).phone.should.equal('+41798880002');
  });

  it('partial address update keeps the stored phone', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.addr.phone@example.test',
      'Leslie',
      'Lamport',
      '+41799990000',
      '900025'
    );
    created.push(privacy.id);

    const added = await privacy.addressAdd({
      name: 'Home',
      note: '',
      floor: '1',
      streetAddress: 'rue phone 1',
      region: 'Genève',
      postalCode: '1203',
      phone: '+41799990001',
      lat: 46.2,
      lng: 6.14
    });
    await privacy.addressUpdate({
      id: added.id,
      name: 'Home updated',
      streetAddress: 'rue phone 1',
      postalCode: '1203'
    });

    CustomerPrivacy.clearCache(privacy.id);
    const fresh = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    fresh.addresses.find(a => a.id === added.id).phone.should.equal('+41799990001');
    fresh.addresses.find(a => a.id === added.id).name.should.equal('Home updated');
  });

  it('address update and remove reject a non-address metadata key', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.addr.guard@example.test',
      'Niklaus',
      'Wirth',
      '+41790000000',
      '900026'
    );
    created.push(privacy.id);

    let updateFailed = false;
    try {
      await privacy.addressUpdate({ id: 'kng_balance', name: 'Nope' });
    } catch (err) {
      updateFailed = true;
    }
    let removeFailed = false;
    try {
      await privacy.addressRemove({ id: 'fname' });
    } catch (err) {
      removeFailed = true;
    }
    updateFailed.should.equal(true);
    removeFailed.should.equal(true);

    const stripe = await $stripe.customers.retrieve(unxor(privacy.id));
    stripe.metadata.kng_balance.should.equal('0');
    stripe.metadata.fname.should.equal('Niklaus');
  });

  it('address ids follow the addr-01 sequence and are never reused', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.addr.seq@example.test',
      'Tony',
      'Hoare',
      '+41791110000',
      '900027'
    );
    created.push(privacy.id);

    const address = {
      name: 'Seq',
      note: '',
      floor: '1',
      streetAddress: 'rue seq 1',
      region: 'Genève',
      postalCode: '1204',
      lat: 46.2,
      lng: 6.14
    };
    const first = await privacy.addressAdd(address);
    const second = await privacy.addressAdd(address);
    await privacy.addressRemove({ id: first.id });
    const third = await privacy.addressAdd(address);

    first.id.should.equal('addr-01');
    second.id.should.equal('addr-11');
    third.id.should.equal('addr-21');
  });

  it('removing the highest legacy address does not free its id', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.addr.legacyseq@example.test',
      'Alan',
      'Kay',
      '+41793330000',
      '900029'
    );
    created.push(privacy.id);
    await $stripe.customers.update(unxor(privacy.id), {
      metadata: {
        addr_seq: '',
        'addr-01': JSON.stringify({ id: 'addr-01', name: 'A', streetAddress: 'rue a', postalCode: '1201' }),
        'addr-11': JSON.stringify({ id: 'addr-11', name: 'B', streetAddress: 'rue b', postalCode: '1202' })
      }
    });
    CustomerPrivacy.clearCache(privacy.id);

    const loaded = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    await loaded.addressRemove({ id: 'addr-11' });
    const added = await loaded.addressAdd({ name: 'C', streetAddress: 'rue c', postalCode: '1203' });

    added.id.should.not.equal('addr-11');
    added.id.should.not.equal('addr-01');
  });

  it('Customer can remove an unreadable address', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.addr.repair@example.test',
      'Grace',
      'Hopper',
      '+41794440000',
      '900030'
    );
    created.push(privacy.id);
    const good = await privacy.addressAdd({ name: 'Good', streetAddress: 'rue good', postalCode: '1209' });
    await $stripe.customers.update(unxor(privacy.id), {
      metadata: { 'addr-11': '{not-json' }
    });
    const customer = await Customer.get(privacy.id);

    await customer.addressRemove({ id: 'addr-11' });

    const fresh = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    fresh.addresses.map(a => a.id).should.eql([good.id]);
    customer.addresses.map(a => a.id).should.eql([good.id]);
  });

  it('profile update and promote over an unreadable address do not cache a partial book', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.addr.partial@example.test',
      'Ada',
      'Lovelace',
      '+41795550001',
      '900031'
    );
    created.push(privacy.id);
    const good = await privacy.addressAdd({ name: 'Good', streetAddress: 'rue good', postalCode: '1210' });
    await $stripe.customers.update(unxor(privacy.id), {
      metadata: { 'addr-11': '{not-json' }
    });
    const editable = await CustomerPrivacy.edit(privacy.id);

    await editable.updateProfile({ email: 'privacy.addr.partial2@example.test' });
    await editable.addressPromote(good.id);

    let failed = false;
    try {
      await CustomerPrivacy.get(privacy.id, { mode: 'load' });
    } catch (err) {
      failed = true;
    }
    failed.should.equal(true);
    const stripe = await $stripe.customers.retrieve(unxor(privacy.id));
    stripe.email.should.equal('privacy.addr.partial2@example.test');
  });

  it('Customer and CustomerPrivacy share one address book', async function() {
    const privacy = await CustomerPrivacy.create(
      'privacy.addr.shared@example.test',
      'John',
      'Backus',
      '+41792220000',
      '900028'
    );
    created.push(privacy.id);
    const customer = await Customer.get(privacy.id);

    const home = await customer.addressAdd({
      name: 'Home',
      note: '',
      floor: '1',
      streetAddress: 'rue shared 1',
      region: 'Genève',
      postalCode: '1207',
      phone: '079 222 00 01',
      lat: 46.2,
      lng: 6.14
    });
    const loaded = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    const work = await loaded.addressAdd({
      name: 'Work',
      note: '',
      floor: '2',
      streetAddress: 'rue shared 2',
      region: 'Genève',
      postalCode: '1208',
      lat: 46.2,
      lng: 6.14
    });
    await customer.addressUpdate({ id: work.id, name: 'Work updated' });

    const fresh = await CustomerPrivacy.get(privacy.id, { mode: 'fresh' });
    fresh.addresses.map(a => a.id).should.eql([home.id, work.id]);
    fresh.addresses.find(a => a.id === home.id).primary.should.equal(true);
    fresh.addresses.find(a => a.id === home.id).phone.should.equal('+41792220001');
    fresh.addresses.find(a => a.id === work.id).name.should.equal('Work updated');
    customer.addresses.map(a => a.id).should.eql([home.id, work.id]);
    customer.addresses.find(a => a.id === home.id).primary.should.equal(true);
  });
});

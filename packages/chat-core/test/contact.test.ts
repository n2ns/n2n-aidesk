import assert from "node:assert/strict";
import { test } from "node:test";
import { createPhoneRules, extractCustomerContact } from "../dist/contact.js";

test("phone rules of one country read national numbers with the trunk prefix and extra digit sets", () => {
  const rules = createPhoneRules({ countryCode: "855", trunkPrefix: "0", digitSets: ["០១២៣៤៥៦៧៨៩"] });
  // without the rules a national number with a leading 0 is not a phone number
  assert.equal(extractCustomerContact(["call me 012 345 678"]), null);
  assert.equal(extractCustomerContact(["call me 012 345 678"], null, rules), "+85512345678");
  // the same number in international form, in Khmer digits or with the country code without + counts once
  assert.equal(
    extractCustomerContact(["012 345 678", "+855 12 345 678", "០១២ ៣៤៥ ៦៧៨", "85512345678"], null, rules),
    "+85512345678",
  );
  // the country code without + and spaced, or in parentheses, is still that country's number, and counts once
  assert.equal(extractCustomerContact(["call 855 12 345 678"], null, rules), "+85512345678");
  assert.equal(extractCustomerContact(["call (855) 12 345 678"], null, rules), "+85512345678");
  assert.equal(extractCustomerContact(["855 12 345 678", "(855) 12 345 678", "012 345 678"], null, rules), "+85512345678");
  // other countries' numbers keep their international form; dates, coordinates and short numbers are not phones
  assert.equal(extractCustomerContact(["+1 555 010 0123"], null, rules), "+15550100123");
  assert.equal(extractCustomerContact(["11.5564, 104.9282 on 2026-12-20, room 42"], null, rules), null);
  assert.throws(() => createPhoneRules({ countryCode: "+855" }), /countryCode/);
  assert.throws(() => createPhoneRules({ countryCode: "855", digitSets: ["០១២"] }), /10 digits/);
});

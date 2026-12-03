import assert from "node:assert/strict";
import test from "node:test";
import { clientKey } from "../src/lib/client-address.js";

test("an IPv4 client is keyed by its address", () => {
  assert.equal(clientKey("203.0.113.10"), "203.0.113.10");
  assert.notEqual(clientKey("203.0.113.10"), clientKey("203.0.113.11"));
});

test("an IPv6 client is keyed by its /64, however the address is written", () => {
  const key = "2001:db8:85a3:42::/64";
  for (const address of [
    "2001:db8:85a3:42::1",
    "2001:0db8:85a3:0042:0000:0000:0000:0001",
    "2001:DB8:85A3:42:ffff:ffff:ffff:ffff",
    "2001:db8:85a3:42:1234:5678:9abc:def0",
    "2001:db8:85a3:42::",
    "2001:db8:85a3:42::192.0.2.1"
  ]) {
    assert.equal(clientKey(address), key, address);
  }
  assert.equal(clientKey("2001:db8:85a3:43::1"), "2001:db8:85a3:43::/64", "the next /64 is another client");
  assert.equal(clientKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(clientKey("::1"), "0:0:0:0::/64");
  assert.equal(clientKey("fe80::1%eth0"), "fe80:0:0:0::/64");
});

test("an IPv4 address written as IPv6 is keyed as IPv4, not by the /64 every IPv4 client shares", () => {
  assert.equal(clientKey("::ffff:203.0.113.10"), "203.0.113.10");
  assert.equal(clientKey("::FFFF:cb00:710a"), "203.0.113.10");
  assert.notEqual(clientKey("::ffff:203.0.113.10"), clientKey("::ffff:203.0.113.11"));
});

test("a value that is not an IP address keeps a key of its own", () => {
  assert.equal(clientKey("unknown"), "unknown");
  assert.equal(clientKey(""), "");
});

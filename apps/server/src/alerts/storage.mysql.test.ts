import test from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import { contract } from "./fixtures.js";
import { AlertStore } from "./store.js";

test("MySQL 8 transaction and outbox contract", { skip: !process.env.MYSQL_TEST_URL }, async t => {
  const url = new URL(process.env.MYSQL_TEST_URL!);
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/guanlan_query_test");
  const pool = mysql.createPool({ uri: url.href, connectionLimit: 1, timezone: "Z" });
  t.after(() => pool.end());
  // A single connection owns all 13 temporary tables until pool.end().
  const store = new AlertStore(pool, "");
  await store.init(true);
  await store.init(true);
  await contract(t, store);
});

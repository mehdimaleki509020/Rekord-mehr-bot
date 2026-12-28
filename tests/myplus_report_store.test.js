import test from "node:test";
import assert from "node:assert/strict";
import { MyPlusReportStore, myPlusReportStorage, uploadLimit } from "../myplus-report-store.js";

test("private temporary upload storage streams bytes and removes completed files", async () => {
  const values = new Map();
  let alarm;
  const store = new MyPlusReportStore({ storage: {
    async setAlarm(time) { alarm = time; },
    async put(entries) { for (const [key, value] of Object.entries(entries)) values.set(key, value); },
    async get(key) { return values.get(key); },
    async deleteAll() { values.clear(); },
    async deleteAlarm() { alarm = undefined; },
  } });
  const files = myPlusReportStorage({ MYPLUS_REPORT_FILES: {
    getByName(path) {
      assert.equal(path, "myplus/test");
      return { fetch: (url, init) => store.fetch(new Request(url, init)) };
    },
  } });
  const path = "myplus/test";
  assert.equal(await files.get(path), null);
  const bytes = new Uint8Array(2 * 1024 * 1024 + 512).map((_, index) => index % 251);
  await files.put(path, bytes);
  assert(alarm > Date.now());
  assert.equal(values.get("metadata").parts, 3);
  assert.deepEqual(new Uint8Array(await (await files.get(path)).arrayBuffer()), bytes);
  await assert.rejects(files.put(path, new Uint8Array(uploadLimit + 1)), /storage write failed/);
  await files.delete(path);
  assert.equal(alarm, undefined);
  assert.equal(await files.get(path), null);
});

export const uploadLimit = 20 * 1024 * 1024;
const partSize = 1024 * 1024;
const retentionMs = 7 * 24 * 60 * 60 * 1000;

export function myPlusReportStorage(env) {
  if (env.MYPLUS_REPORTS) return env.MYPLUS_REPORTS;
  if (!env.MYPLUS_REPORT_FILES) return null;
  const object = path => env.MYPLUS_REPORT_FILES.getByName(path);
  const endpoint = "https://myplus-storage.invalid/";
  return {
    async put(path, bytes) {
      const result = await object(path).fetch(endpoint, { method: "PUT", body: bytes });
      if (!result.ok) throw new Error("Report storage write failed");
    },
    async get(path) {
      const result = await object(path).fetch(endpoint);
      if (result.status === 404) return null;
      if (!result.ok) throw new Error("Report storage read failed");
      return result;
    },
    async delete(path) {
      const result = await object(path).fetch(endpoint, { method: "DELETE" });
      if (!result.ok) throw new Error("Report storage cleanup failed");
    },
  };
}

export class MyPlusReportStore {
  constructor(state) {
    this.storage = state.storage;
  }

  async fetch(request) {
    if (request.method === "PUT") {
      const bytes = await request.arrayBuffer();
      if (!bytes.byteLength || bytes.byteLength > uploadLimit) return new Response(null, { status: 413 });
      const parts = Math.ceil(bytes.byteLength / partSize);
      const entries = { metadata: { parts, length: bytes.byteLength } };
      for (let index = 0; index < parts; index++) {
        entries["part-" + index] = bytes.slice(index * partSize, (index + 1) * partSize);
      }
      await this.storage.setAlarm(Date.now() + retentionMs);
      await this.storage.put(entries);
      return new Response(null, { status: 201 });
    }
    if (request.method === "DELETE") {
      await this.alarm();
      return new Response(null, { status: 204 });
    }
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const data = await this.storage.get("metadata");
    if (!data) return new Response(null, { status: 404 });
    let index = 0;
    const body = new ReadableStream({
      pull: async controller => {
        if (index >= data.parts) {
          controller.close();
          return;
        }
        const bytes = await this.storage.get("part-" + index++);
        if (bytes) controller.enqueue(new Uint8Array(bytes));
        else controller.error(new Error("Missing file segment"));
      },
    });
    return new Response(body, {
      headers: { "Content-Type": "application/octet-stream", "Content-Length": String(data.length) },
    });
  }

  async alarm() {
    await this.storage.deleteAll();
    await this.storage.deleteAlarm();
  }
}

// ops.vlerp.dev: static page, llms.txt, installers and checksums come from assets.
// Binaries are stored as parts (the per-asset size limit is 25 MiB) and joined here.
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("method not allowed", { status: 405 });
    const m = url.pathname.match(/^\/dl\/(ops-[a-z0-9-]+(?:\.exe)?)$/);
    if (!m) return env.ASSETS.fetch(req);
    const manRes = await env.ASSETS.fetch(new URL("/dl/manifest.json", url));
    if (!manRes.ok) return new Response("not found", { status: 404 });
    const entry = (await manRes.json())[m[1]];
    if (!entry) return new Response("not found", { status: 404 });
    const headers = {
      "content-type": "application/octet-stream",
      "content-disposition": `attachment; filename="${m[1]}"`,
      "content-length": String(entry.size),
      "x-ops-sha256": entry.sha256,
      "cache-control": "public, max-age=300",
    };
    if (req.method === "HEAD") return new Response(null, { headers });
    const { readable, writable } = new FixedLengthStream(entry.size);
    (async () => {
      try {
        for (const part of entry.parts) {
          const r = await env.ASSETS.fetch(new URL(`/dl/parts/${part}`, url));
          if (!r.ok || !r.body) throw new Error(`missing part ${part}`);
          await r.body.pipeTo(writable, { preventClose: true });
        }
        await writable.close();
      } catch (e) {
        await writable.abort(e);
      }
    })();
    return new Response(readable, { headers });
  },
};

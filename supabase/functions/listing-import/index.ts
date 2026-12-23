const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const allowedDomains = ["zoopla.co.uk", "rightmove.co.uk"];
const maxHtmlBytes = 2 * 1024 * 1024;
const maxRedirects = 4;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

function isAuthenticatedUser(request: Request): boolean {
  const token = request.headers.get("authorization")?.match(/^Bearer\s+([^.]+)\.([^.]+)\./i)?.[2];
  if (!token) return false;
  try {
    const claims = JSON.parse(atob(token.replace(/-/g, "+").replace(/_/g, "/")));
    return claims.role === "authenticated" && typeof claims.sub === "string" && claims.sub.length > 0;
  } catch {
    return false;
  }
}

function validateListingUrl(value: unknown): URL {
  if (typeof value !== "string" || value.length > 2048) {
    throw new Error("Provide a listing URL under 2048 characters.");
  }
  const url = new URL(value);
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    !allowedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`))
  ) {
    throw new Error("Only HTTPS Zoopla and Rightmove listing URLs are supported.");
  }
  return url;
}

function decodeHtml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);?/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&pound;/gi, "£")
    .replace(/&nbsp;/gi, " ");
}

function attribute(tag: string, name: string): string {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return decodeHtml(match?.[1] ?? match?.[2] ?? match?.[3] ?? "");
}

function metadata(html: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const key = attribute(tag, "property") || attribute(tag, "name") || attribute(tag, "itemprop");
    const content = attribute(tag, "content");
    if (key && content) result[key.toLowerCase()] = content;
  }
  return result;
}

function flatten(value: unknown, output: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    for (const item of value) flatten(item, output);
  } else if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    output.push(object);
    for (const [key, child] of Object.entries(object)) {
      if (key !== "image" && child && typeof child === "object") flatten(child, output);
    }
  }
  return output;
}

function readStructuredData(html: string): Record<string, unknown>[] {
  const output: Record<string, unknown>[] = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!/application\/ld\+json/i.test(match[1])) continue;
    try {
      flatten(JSON.parse(decodeHtml(match[2])), output);
    } catch {
      // Ignore malformed JSON-LD and continue with other listing metadata.
    }
  }
  return output;
}

function text(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value).trim();
  return "";
}

function addressText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!value || typeof value !== "object") return "";
  const address = value as Record<string, unknown>;
  return [
    text(address.streetAddress),
    text(address.addressLocality),
    text(address.addressRegion),
    text(address.postalCode),
  ].filter(Boolean).join(", ");
}

function numericValue(value: unknown): number {
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return numericValue(object.price ?? object.value);
  }
  const raw = text(value).replace(/,/g, "").match(/\d+(?:\.\d+)?/);
  if (!raw) return 0;
  const amount = Number(raw[0]);
  return Number.isFinite(amount) ? amount : 0;
}

function extractListing(html: string, requestedUrl: string) {
  const meta = metadata(html);
  const nodes = readStructuredData(html);
  const candidates = nodes.filter((node) =>
    node.address || node.offers || node.numberOfBedrooms || node.name
  );
  const listing = candidates.find((node) => {
    const type = Array.isArray(node["@type"]) ? node["@type"].join(" ") : text(node["@type"]);
    return /realestatelisting|singlefamilyresidence|apartment|house|residence|product/i.test(type);
  }) ?? candidates[0] ?? {};

  const offer = listing.offers;
  const offerObject = Array.isArray(offer) ? offer[0] : offer;
  const offerData = offerObject && typeof offerObject === "object"
    ? offerObject as Record<string, unknown>
    : {};
  const price = numericValue(
    listing.price ?? offerData.price ?? offerData.priceSpecification ?? meta["product:price:amount"],
  );
  const address = addressText(listing.address) ||
    addressText(nodes.find((node) => node["@type"] === "PostalAddress"));
  const title = text(listing.name) || meta["og:title"] ||
    decodeHtml(html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] ?? "").trim();
  const description = text(listing.description) || meta["og:description"] || meta.description || "";
  const bedValue = listing.numberOfBedrooms ?? listing.numberOfRooms ??
    nodes.find((node) => node.numberOfBedrooms)?.numberOfBedrooms;
  const beds = numericValue(bedValue) || Number((`${title} ${description}`).match(/\b(\d+)[\s-]*bed(?:room)?s?\b/i)?.[1] ?? 0);

  if (!address && !title && !price && !beds && !description) {
    throw new Error("No listing details were found on that page. It may be unavailable to the importer.");
  }
  return { address, title, price, beds, description, url: requestedUrl };
}

async function readHtml(url: URL): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    let current = url;
    for (let redirects = 0; redirects <= maxRedirects; redirects++) {
      validateListingUrl(current.href);
      const response = await fetch(current, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: { "Accept": "text/html,application/xhtml+xml" },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location || redirects === maxRedirects) throw new Error("The listing redirected too many times.");
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`The listing site returned HTTP ${response.status}.`);
      }
      if (!/text\/html|application\/xhtml\+xml/i.test(response.headers.get("content-type") ?? "")) {
        await response.body?.cancel();
        throw new Error("The listing URL did not return an HTML page.");
      }
      const declaredLength = Number(response.headers.get("content-length") ?? 0);
      if (declaredLength > maxHtmlBytes) {
        await response.body?.cancel();
        throw new Error("The listing page is too large to read.");
      }
      if (!response.body) return "";
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxHtmlBytes) {
          await reader.cancel();
          throw new Error("The listing page is too large to read.");
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return new TextDecoder().decode(bytes);
    }
    throw new Error("The listing redirected too many times.");
  } finally {
    clearTimeout(timeout);
  }
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse({ error: "Use POST to import listing details." }, 405);
  if (!isAuthenticatedUser(request)) return jsonResponse({ error: "Sign in to import listing details." }, 401);

  try {
    const contentLength = Number(request.headers.get("content-length") ?? 0);
    if (contentLength > 4096) return jsonResponse({ error: "The import request is too large." }, 413);
    const body = await request.json();
    const url = validateListingUrl(body?.url);
    const html = await readHtml(url);
    return jsonResponse(extractListing(html, url.href));
  } catch (error) {
    const message = error instanceof Error ? error.message : "The listing could not be read.";
    const status = message.startsWith("Only HTTPS") || message.startsWith("Provide a listing URL") ? 400 : 422;
    return jsonResponse({ error: message }, status);
  }
});

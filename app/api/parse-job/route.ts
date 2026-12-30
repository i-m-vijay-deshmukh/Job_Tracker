import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";

const SUPPORTED_HOSTS = [
  "greenhouse.io", "lever.co", "ashbyhq.com", "myworkdayjobs.com", "workday.com",
  "smartrecruiters.com", "linkedin.com", "indeed.com", "workable.com", "jobvite.com",
  "icims.com", "bamboohr.com", "careers.honeywell.com",
];
const MAX_HTML_BYTES = 1_000_000;

function isSupportedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return SUPPORTED_HOSTS.some((domain) => host === domain || host.endsWith("." + domain));
}

function sameAllowedSite(first: string, second: string): boolean {
  return SUPPORTED_HOSTS.some((domain) => {
    const firstHost = first.toLowerCase();
    const secondHost = second.toLowerCase();
    const firstMatches = firstHost === domain || firstHost.endsWith("." + domain);
    const secondMatches = secondHost === domain || secondHost.endsWith("." + domain);
    return firstMatches && secondMatches;
  });
}
function attr(tag: string, name: string): string | null {
  const match = tag.match(new RegExp("\\b" + name + "\\s*=\\s*[\\\"']([^\\\"']*)[\\\"']", "i"));
  return match?.[1] ?? null;
}
function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);?/g, (_, num: string) => String.fromCodePoint(Number(num)))
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&").replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&ndash;/gi, "–").replace(/&mdash;/gi, "—");
}
function cleanText(value: unknown): string {
  if (typeof value !== "string") return "";
  return decodeEntities(value.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}
function getMeta(html: string, key: string): string {
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const name = attr(tag, "property") ?? attr(tag, "name");
    if (name?.toLowerCase() === key.toLowerCase()) return cleanText(attr(tag, "content"));
  }
  return "";
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function findPosting(value: unknown, depth = 0): Record<string, unknown> | null {
  if (depth > 6) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findPosting(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  const type = value["@type"];
  const types = Array.isArray(type) ? type : [type];
  if (types.some((item) => typeof item === "string" && item.split("/").pop() === "JobPosting")) return value;
  return Array.isArray(value["@graph"]) ? findPosting(value["@graph"], depth + 1) : null;
}
async function readLimited(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_HTML_BYTES) {
      await reader.cancel();
      throw new Error("Page too large.");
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
function parseSkills(value: unknown): string[] {
  const candidates = Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,;\n]/) : [];
  return Array.from(new Set(candidates.map(cleanText).filter(Boolean))).slice(0, 30);
}
function extractDetails(html: string) {
  let posting: Record<string, unknown> | null = null;
  const scripts = html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
  for (const match of scripts) {
    try {
      posting = findPosting(JSON.parse(match[1]));
      if (posting) break;
    } catch {
      // Ignore unrelated or malformed JSON-LD blocks.
    }
  }
  const organization = isRecord(posting?.hiringOrganization) ? posting.hiringOrganization : null;
  const companyName = cleanText(organization?.name);
  const titleTag = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "";
  const title = cleanText(posting?.title) || getMeta(html, "og:title") || cleanText(titleTag);
  const description = cleanText(posting?.description) || getMeta(html, "og:description");
  return {
    company_name: companyName || null,
    job_title: title || null,
    job_description: description || null,
    skills: parseSkills(posting?.skills),
  };
}

export async function POST(request: Request) {
  const supabase = createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Not signed in." }, { status: 401 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Send a valid JSON request." }, { status: 400 });
  }
  const rawUrl = isRecord(body) && typeof body.url === "string" ? body.url.trim() : "";
  if (!rawUrl || rawUrl.length > 2048) {
    return NextResponse.json({ error: "Enter a job posting URL (up to 2,048 characters)." }, { status: 400 });
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return NextResponse.json({ error: "Enter a valid job posting URL." }, { status: 400 });
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) {
    return NextResponse.json({ error: "Use a public HTTPS job posting URL." }, { status: 400 });
  }
  if (!isSupportedHost(url.hostname)) {
    return NextResponse.json({ error: "Automatic fetch supports public Greenhouse, Lever, Ashby, Workday, SmartRecruiters, LinkedIn, Indeed, Workable, Jobvite, iCIMS, BambooHR, and Honeywell pages. You can still enter details manually." }, { status: 422 });
  }

  // Honeywell's "jobs/preview/:id" link is a preview route; its public
  // structured job page uses the canonical "job/:id" path.
  if (url.hostname.toLowerCase() === "careers.honeywell.com") {
    const segments = url.pathname.split("/").filter(Boolean);
    const jobId = segments[5];
    const isPreviewPath =
      segments.slice(0, 5).join("/").toLowerCase() === "en/sites/honeywell/jobs/preview" &&
      typeof jobId === "string" &&
      jobId.length > 0 &&
      Array.from(jobId).every((character) => character >= "0" && character <= "9");
    if (isPreviewPath) url.pathname = "/en/sites/Honeywell/job/" + jobId;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    let currentUrl = url;
    let response: Response | undefined;
    for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
      response = await fetch(currentUrl.toString(), {
        headers: { Accept: "text/html,application/xhtml+xml" },
        redirect: "manual",
        signal: controller.signal,
        cache: "no-store",
      });
      if (response.status < 300 || response.status >= 400) break;
      const location = response.headers.get("location");
      if (!location || redirectCount === 3) {
        return NextResponse.json({ error: "This job page redirects too many times. Try its final job page link." }, { status: 422 });
      }
      const nextUrl = new URL(location, currentUrl);
      if (
        nextUrl.protocol !== "https:" ||
        nextUrl.username ||
        nextUrl.password ||
        (nextUrl.port && nextUrl.port !== "443") ||
        !isSupportedHost(nextUrl.hostname) ||
        !sameAllowedSite(url.hostname, nextUrl.hostname)
      ) {
        return NextResponse.json({ error: "The job page redirected to an unsupported site." }, { status: 422 });
      }
      currentUrl = nextUrl;
    }
    if (!response || (response.status >= 300 && response.status < 400)) {
      return NextResponse.json({ error: "Could not follow the job page redirect." }, { status: 422 });
    }
    if (!response.ok) {
      return NextResponse.json({ error: "The job site did not allow the page to be read. You can enter details manually." }, { status: 422 });
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!/text\/html|application\/xhtml\+xml/i.test(contentType)) {
      return NextResponse.json({ error: "That link did not return a readable job page." }, { status: 422 });
    }
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_HTML_BYTES) {
      return NextResponse.json({ error: "That job page is too large to read safely." }, { status: 422 });
    }
    const details = extractDetails(await readLimited(response));
    if (!details.company_name && !details.job_title && !details.job_description) {
      return NextResponse.json({ error: "No job details were found on this page. You can enter details manually." }, { status: 422 });
    }
    return NextResponse.json(details);
  } catch (error) {
    const message = error instanceof Error && error.name === "AbortError"
      ? "The job site took too long to respond. You can enter details manually."
      : "Could not read that job page. You can enter details manually.";
    return NextResponse.json({ error: message }, { status: 422 });
  } finally {
    clearTimeout(timeout);
  }
}

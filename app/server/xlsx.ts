// Reads one tab of an .xlsx file as rows of text, with no library: an .xlsx is a zip of XML files. Enough for
// the producer's mic chart (shared strings, rich text, numbers). Works in the browser and in Node (both have
// DecompressionStream). No Node or DOM-only APIs beyond that; erasable TypeScript only.

interface ZipEntry {
  name: string;
  method: number;
  size: number;
  offset: number;
}

function entries(b: Uint8Array): ZipEntry[] {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) {
    if (v.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not an .xlsx file (no zip directory)");
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out: ZipEntry[] = [];
  const dec = new TextDecoder();
  for (let k = 0; k < count; k++) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error("Damaged .xlsx file");
    const method = v.getUint16(p + 10, true);
    const size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true);
    const extra = v.getUint16(p + 30, true);
    const comment = v.getUint16(p + 32, true);
    const offset = v.getUint32(p + 42, true);
    out.push({ name: dec.decode(b.subarray(p + 46, p + 46 + nameLen)), method, size, offset });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

async function readEntry(b: Uint8Array, e: ZipEntry): Promise<string> {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const start = e.offset + 30 + v.getUint16(e.offset + 26, true) + v.getUint16(e.offset + 28, true);
  const raw = b.slice(start, start + e.size);
  if (e.method === 0) return new TextDecoder().decode(raw);
  if (e.method !== 8) throw new Error(`Unsupported compression in ${e.name}`);
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Response(stream).text();
}

const unescape = (t: string) => t.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&");
/** All the <t> texts inside one element (rich text has several runs). */
const texts = (xml: string) => [...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => unescape(m[1])).join("");
const colIndex = (ref: string) => [...(/^[A-Z]+/.exec(ref)?.[0] ?? "A")].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

/** The tab's names, in order. */
export async function xlsxSheetNames(bytes: Uint8Array): Promise<string[]> {
  const z = entries(bytes);
  const wb = z.find((e) => e.name === "xl/workbook.xml");
  if (!wb) throw new Error("Not an .xlsx file (no workbook)");
  return [...(await readEntry(bytes, wb)).matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)].map((m) => unescape(m[1]));
}

/** One tab as rows of cell text (row 1 first; empty cells are ""). `name` is matched without case or spaces. */
export async function readXlsxSheet(bytes: Uint8Array, name: string): Promise<string[][]> {
  const z = entries(bytes);
  const get = async (n: string) => {
    const e = z.find((x) => x.name === n);
    return e ? readEntry(bytes, e) : null;
  };
  const wb = await get("xl/workbook.xml");
  const rels = await get("xl/_rels/workbook.xml.rels");
  if (!wb || !rels) throw new Error("Not an .xlsx file");
  const want = name.replace(/\s+/g, "").toLowerCase();
  const sheet = [...wb.matchAll(/<sheet\b[^>]*>/g)].map((m) => m[0]).find((t) => (/\bname="([^"]*)"/.exec(t)?.[1] ?? "").replace(/\s+/g, "").toLowerCase() === want);
  if (!sheet) throw new Error(`No tab “${name}” (tabs: ${(await xlsxSheetNames(bytes)).join(", ")})`);
  const rid = /\br:id="([^"]*)"/.exec(sheet)?.[1];
  const target = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((t) => t.includes(`Id="${rid}"`));
  const path = /Target="([^"]*)"/.exec(target ?? "")?.[1];
  if (!path) throw new Error(`Tab “${name}” has no sheet file`);
  const xml = await get(path.startsWith("/") ? path.slice(1) : `xl/${path}`);
  if (!xml) throw new Error(`Tab “${name}” is missing from the file`);
  const sst = await get("xl/sharedStrings.xml");
  const strings = sst ? [...sst.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1])) : [];
  const rows: string[][] = [];
  for (const m of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const r = Number(/\br="(\d+)"/.exec(m[0])?.[1] ?? rows.length + 1) - 1;
    const cells: string[] = [];
    for (const c of (m[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = c[1];
      const body = c[2] ?? "";
      const i = colIndex(/\br="([A-Z]+)\d+"/.exec(attrs)?.[1] ?? "A");
      const t = /\bt="([^"]*)"/.exec(attrs)?.[1];
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let text = "";
      if (t === "s" && v !== undefined) text = strings[Number(v)] ?? "";
      else if (t === "inlineStr") text = texts(body);
      else if (v !== undefined) text = unescape(v).replace(/\.0+$/, "");
      while (cells.length < i) cells.push("");
      cells[i] = text;
    }
    rows[r] = cells;
  }
  return Array.from(rows, (r) => r ?? []);
}

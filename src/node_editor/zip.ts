// Minimal ZIP writer. Entries are "stored" (no compression): the payloads are PNGs, which are
// already compressed, so deflating them again would cost time for almost no gain.
// Limits (no ZIP64): < 65535 entries and < 4 GiB in total.

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

export function crc32(bytes: Uint8Array): number {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
    name: string;   // path inside the archive, "/" separated
    data: Blob;
}

const UTF8_FLAG = 0x0800;
const MAX_ZIP_BYTES = 0xffffffff;

function dosDateTime(date: Date): { time: number; date: number } {
    return {
        time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
        date: ((Math.max(1980, date.getFullYear()) - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    };
}

export async function createZip(entries: ZipEntry[], modified = new Date()): Promise<Blob> {
    if (entries.length >= 0xffff) throw new Error("Too many files for a zip archive");

    const encoder = new TextEncoder();
    const stamp = dosDateTime(modified);
    const parts: BlobPart[] = [];
    const central: ArrayBuffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const name = encoder.encode(entry.name);
        const size = entry.data.size;
        const crc = crc32(new Uint8Array(await entry.data.arrayBuffer()));
        if (offset + 30 + name.length + size > MAX_ZIP_BYTES) {
            throw new Error("Export is larger than 4 GB; use fewer frames or a smaller size");
        }

        const local = new ArrayBuffer(30 + name.length);
        const l = new DataView(local);
        l.setUint32(0, 0x04034b50, true);       // local file header signature
        l.setUint16(4, 20, true);               // version needed
        l.setUint16(6, UTF8_FLAG, true);
        l.setUint16(8, 0, true);                // method: stored
        l.setUint16(10, stamp.time, true);
        l.setUint16(12, stamp.date, true);
        l.setUint32(14, crc, true);
        l.setUint32(18, size, true);            // compressed size
        l.setUint32(22, size, true);            // uncompressed size
        l.setUint16(26, name.length, true);
        l.setUint16(28, 0, true);               // extra length
        new Uint8Array(local, 30).set(name);
        parts.push(local, entry.data);

        const header = new ArrayBuffer(46 + name.length);
        const c = new DataView(header);
        c.setUint32(0, 0x02014b50, true);       // central directory header signature
        c.setUint16(4, 20, true);               // version made by
        c.setUint16(6, 20, true);               // version needed
        c.setUint16(8, UTF8_FLAG, true);
        c.setUint16(10, 0, true);               // method: stored
        c.setUint16(12, stamp.time, true);
        c.setUint16(14, stamp.date, true);
        c.setUint32(16, crc, true);
        c.setUint32(20, size, true);
        c.setUint32(24, size, true);
        c.setUint16(28, name.length, true);
        // extra length, comment length, disk number, internal attrs, external attrs: all 0
        c.setUint32(42, offset, true);          // offset of the local header
        new Uint8Array(header, 46).set(name);
        central.push(header);

        offset += 30 + name.length + size;
    }

    const centralSize = central.reduce((sum, buffer) => sum + buffer.byteLength, 0);
    const end = new ArrayBuffer(22);
    const e = new DataView(end);
    e.setUint32(0, 0x06054b50, true);           // end of central directory signature
    e.setUint16(8, entries.length, true);       // entries on this disk
    e.setUint16(10, entries.length, true);      // total entries
    e.setUint32(12, centralSize, true);
    e.setUint32(16, offset, true);              // central directory offset

    return new Blob([...parts, ...central, end], { type: "application/zip" });
}

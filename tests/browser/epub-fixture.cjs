// EPUBs for the browser checks (LIB-37 to LIB-40), made here rather than
// kept as binary fixtures, so what they hold can be read: a small EPUB 3 of
// two chapters with its own contents (one entry pointing inside a chapter),
// a picture, maths, a link from one chapter to a place in the other, a
// chapter that isn't well-formed XHTML (as older EPUBs' often aren't), and a
// font hidden by IDPF's obfuscation. `locked` encrypts a chapter as Adobe's
// DRM does.
const { deflateRawSync } = require("node:zlib");

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A zip of `files` ([name, Buffer | string]): the first stored, as EPUB's `mimetype` must be, the rest deflated. */
function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  files.forEach(([name, content], i) => {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const method = i === 0 ? 0 : 8;
    const packed = method === 0 ? data : deflateRawSync(data);
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, packed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  });
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

/** A 1×1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

/** Paragraphs enough that a chapter takes more than a screen, so the reader scrolls to it. */
const filler = (what) => Array.from({ length: 30 }, (_, i) => `<p>${what}, paragraph ${i + 2}: more on how it works.</p>`).join("\n  ");

function makeEpub({ locked = false } = {}) {
  const encryption = locked
    ? `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/text/ch1.xhtml"/></enc:CipherData></enc:EncryptedData>
</encryption>`
    : `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/>
    <enc:CipherData><enc:CipherReference URI="OEBPS/fonts/serif.otf"/></enc:CipherData></enc:EncryptedData>
</encryption>`;
  return zip([
    ["mimetype", "application/epub+zip"],
    [
      "META-INF/container.xml",
      `<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`,
    ],
    ["META-INF/encryption.xml", encryption],
    [
      "OEBPS/content.opf",
      `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">urn:uuid:7b0c1c50-0000-4000-8000-000000000001</dc:identifier>
    <dc:title>Of Gears and Levers</dc:title>
    <dc:creator id="a1">Ada Example</dc:creator>
    <meta refines="#a1" property="role" scheme="marc:relators">aut</meta>
    <dc:creator id="e1">Ed Itor</dc:creator>
    <meta refines="#e1" property="role" scheme="marc:relators">edt</meta>
    <dc:date>1871-03-02</dc:date>
    <dc:language>en</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml" properties="mathml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="gear" href="images/gear.png" media-type="image/png"/>
    <item id="css" href="style.css" media-type="text/css"/>
    <item id="font" href="fonts/serif.otf" media-type="font/otf"/>
  </manifest>
  <spine><itemref idref="ch1"/><itemref idref="ch2"/></spine>
</package>`,
    ],
    [
      "OEBPS/nav.xhtml",
      `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>Contents</title></head>
<body>
  <nav epub:type="toc"><h1>Contents</h1>
    <ol>
      <li><a href="text/ch1.xhtml">I. Gears</a>
        <ol><li><a href="text/ch1.xhtml#teeth">On teeth</a></li></ol>
      </li>
      <li><a href="text/ch2.xhtml">II. Levers</a></li>
    </ol>
  </nav>
  <nav epub:type="landmarks"><ol><li><a epub:type="bodymatter" href="text/ch1.xhtml">Start</a></li></ol></nav>
</body>
</html>`,
    ],
    [
      "OEBPS/text/ch1.xhtml",
      `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Gears</title><link rel="stylesheet" href="../style.css"/></head>
<body>
  <h1 id="top">Gears</h1>
  <p>A gear turns another, chapter one paragraph one.</p>
  <figure><img src="../images/gear.png" alt="A gear"/><figcaption>A gear, drawn small.</figcaption></figure>
  <h2 id="teeth">On teeth</h2>
  ${filler("Gears")}
  <p>Its teeth mesh, <math xmlns="http://www.w3.org/1998/Math/MathML" alttext="n_1 r_1 = n_2 r_2"><mi>n</mi></math>; for more, <a href="ch2.xhtml#fulcrum">see the fulcrum</a>.</p>
  <script>window.evil = 1;</script>
</body>
</html>`,
    ],
    [
      "OEBPS/text/ch2.xhtml",
      `<html><head><title>Levers</title></head>
<body>
  <h1>Levers</h1>
  <p id="fulcrum">The fulcrum&nbsp;holds, chapter two paragraph one.</p>
  <p>Back to <a href="ch1.xhtml#teeth">the teeth</a>, or <a href="https://example.com/levers">elsewhere</a>.</p>
  ${filler("Levers")}
</body>
</html>`,
    ],
    ["OEBPS/images/gear.png", PNG],
    ["OEBPS/style.css", "p { color: red; }"],
    ["OEBPS/fonts/serif.otf", Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])],
  ]);
}

module.exports = { makeEpub };

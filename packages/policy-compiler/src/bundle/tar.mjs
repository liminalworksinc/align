// A small tar writer and a strict reader. The same files always give the same bytes, and the reader accepts only those
// exact bytes: no links, no odd names, no spare data.
import { refuse } from "./canonical.mjs";
const NAME = /^\.?[a-z][a-z.]{0,60}$/;

function header(name, size) {
  const h = Buffer.alloc(512);
  h.write(name, 0);
  h.write("0000644\u00000000000\u00000000000\u0000", 100);
  h.write(`${size.toString(8).padStart(11, "0")}\u000000000000000\u0000        0`, 124);
  h.write("ustar\u000000", 257);
  h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\u0000 `, 148);
  return h;
}
export function writeTar(files) {
  const parts = [];
  for (const [name, data] of Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!NAME.test(name)) refuse("invalid", `"${name}" cannot be a file name in a bundle`);
    parts.push(header(name, data.length), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}
export function readTar(bytes) {
  const files = {};
  let at = 0;
  while (at + 1024 < bytes.length) {
    const name = bytes.toString("latin1", at, bytes.indexOf(0, at));
    const size = parseInt(bytes.toString("latin1", at + 124, at + 135), 8);
    if (!NAME.test(name) || !Number.isSafeInteger(size) || Object.hasOwn(files, name)) refuse("tampered", "the bundle archive is damaged");
    files[name] = bytes.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  if (!writeTar(files).equals(bytes)) refuse("tampered", "the bundle archive is damaged");
  return files;
}

# LLP 0022: Images on tasks

**Type:** Decision
**Status:** Implemented on branch
**Date:** 2026-12-23

Sharing an image should be as easy as sharing text. There is no limit on
number or size other than the disk of the canvas host.

## Storage

Bytes are files in `images/` beside `planning.sqlite`, named by SHA-256, in a
directory only the owner can read. Records are SQLite rows keyed by item, so
images follow an item into every space, like its description.

An image has its own revision and operation ID. Adding one does not change
the item revision. A text edit that is open while a screenshot lands stays
valid.

An upload streams to a temporary file, is identified from its bytes, then
renamed into place before its record is committed. A failure removes the
temporary file. It also removes a new file that no record names. Equal bytes
are stored once.

Removing an image hides its record and keeps the bytes, so undo always works.
There is no purge command. Add one if disk use becomes a problem.

A backup copies the database first and the directory second. Files never
change, so the later copy holds every file the earlier database names.

## Serving

Uploads are untrusted. The type comes from the bytes, never from a name or a
header. PNG, JPEG, WebP, GIF, AVIF, SVG and HEIC are accepted. A browser that
cannot show one, usually HEIC, says so and offers a download.

An image is read through its space and item, so it follows the visibility of
the task. The response has a fixed type, `nosniff`, a sandboxed policy that
allows no script, and private caching that revalidates each time. SVG is an
attachment when opened directly. The canvas shows it only through `<img>`,
where a browser runs no script.

A description link to an image on the same canvas origin is shown inline. A
link to any other origin is never fetched.

## Agents

Commands run on the canvas host write directly. A remote client signs its
upload with its existing planning key. The signature covers the origin,
method, path, space, task, operation, content hash, size and a short expiry.
The body is then streamed and must match the signed hash and size. The grant
is checked again when the record is saved. The operation ID makes a retry
return the first result.

Task reads list images with ID, caption, type and dimensions. They never
include bytes. An agent fetches the ones it needs.

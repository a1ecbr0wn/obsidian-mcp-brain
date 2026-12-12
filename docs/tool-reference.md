---
layout: docs
title: "Tool reference | obsidian-mcp-brain"
nav_order: 6
---

## Tool reference

This page is generated from the tool definitions the server sends to a client.
Do not edit it: change the definition and run `npm run docs:tools`. Every tool
except `list-vaults` and `get-setup-status` takes a `vault` argument.

## `list-notes`

Title: List notes

List the notes (.md files) in the vault, or scoped to a folder. To list other
files, such as scripts, PDFs or images, use list-files. Returns sorted
vault-relative paths, each with a tab-separated ISO 8601 last-modified
timestamp.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `path` | string | no | Optional vault-relative folder to scope the listing. |

## `list-files`

Title: List files

List every file in the vault, or scoped to a folder, whatever its type: scripts,
PDFs, images and other attachments as well as notes. This is the tool to find a
file for read-file, replace-file, move-file or delete-file, or to check what is
there before create-file, fetch-file or upload-file. Returns sorted
vault-relative paths, each with a tab-separated ISO 8601 last-modified timestamp
and the size in bytes. list-notes lists the notes only.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `path` | string | no | Optional vault-relative folder to scope the listing. |
| `extension` | string | no | Optional file extension to list, without a dot, ignoring case. Default: \* (every file). Wildcards: \* matches any run of characters and ? one character, so pdf lists PDFs, p\* lists pdf and png, and sh lists shell scripts. |

## `list-tags`

Title: List tags

List all unique tags (from YAML frontmatter) used across vault notes, one per
line as tag\<TAB\>count, sorted by tag, where count is the number of notes
carrying it. Optionally scope to a subdirectory.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `path` | string | no | Optional vault-relative path to scope the search. |

## `search-tags`

Title: Search tags

Find notes that have ALL of the specified tags (YAML frontmatter). Returns
vault-relative paths.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `tags` | array of string | yes | Tags that notes must all have. |
| `path` | string | no | Optional vault-relative path to scope the search. |

## `new-notes`

Title: Recently created notes

List notes created in the last 7 days, or since a provided ISO 8601 timestamp.
Returns vault-relative paths.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `since` | string | no | ISO 8601 timestamp; defaults to 7 days ago. |
| `path` | string | no | Optional vault-relative path to scope the search. |

## `changed-notes`

Title: Recently changed notes

List notes modified in the last 7 days, or since a provided ISO 8601 timestamp.
Returns vault-relative paths.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `since` | string | no | ISO 8601 timestamp; defaults to 7 days ago. |
| `path` | string | no | Optional vault-relative path to scope the search. |

## `list-vaults`

Title: List vaults

List all configured Obsidian vaults.

Takes no parameters.

## `get-setup-status`

Title: Get setup status

List the companion skills and agents that make this server's tools work better,
the server version, and how to install them on each Claude surface (Claude Code,
Cowork, Claude Desktop chat, claude.ai). Call it once before the first use of
read-file or upload-file, unless those skills are already in your skill list. It
does not know what you have installed: compare the list with your own skills,
and a skill's metadata.version with the server version. Takes no parameters and
touches no vault.

Takes no parameters.

## `read-note`

Title: Read note

Read a note. operation chooses what: read (the default) returns the whole note
as raw markdown; outline lists its headings, with line ranges and sizes; section
returns one section, selected by heading (and occurrence, if the heading
repeats); frontmatter returns only the frontmatter block, for checking many
notes without their bodies. Every read but outline is followed by a second
content item with the note's ISO 8601 last-modified timestamp (Last-Modified)
and a third with a hash (Read-Hash), which edit-note requires as expectedMtime
and expectedHash. A read gives the hash of the whole note, a section read the
hash of that section and a frontmatter read the hash of the frontmatter block;
outline gives no hash. A long note is refused rather than cut short: call again
with operation outline to list its headings, then with operation section and
heading to read one section. A section is the heading line and everything under
it up to the next heading of the same or higher level, sub-sections included,
the extent edit-note's section operations work on, without the blank lines that
follow it. outline: true and a heading without operation still work, as older
forms of outline and section.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Filename including .md extension. |
| `folder` | string | no | Optional vault-relative folder. |
| `operation` | string | no | What to read: read (the whole note, the default), outline (its headings), section (one section; needs heading) or frontmatter (only the frontmatter block). outline, section and frontmatter work on markdown notes only. One of `read`, `outline`, `section`, `frontmatter`. |
| `outline` | boolean | no | Older form of operation outline: if true, return the note's list of headings instead of its content. Cannot be combined with heading or operation. |
| `heading` | string | no | Exact heading text of the section to return, as edit-note's heading parameter selects it. Needs operation section, or no operation at all. |
| `occurrence` | integer | no | Disambiguates when heading matches more than once (1-based), as in edit-note. Needs heading. |

## `create-note`

Title: Create note

Create a new note. Fails if the note already exists; to change an existing note
use edit-note (append, prepend, replace, replace-section or delete-section).

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Filename including .md extension. |
| `folder` | string | no | Optional vault-relative folder. |
| `content` | string | no | Markdown content. |

## `edit-note`

Title: Edit note

Edit an existing note: append or prepend content, replace the whole note,
replace or delete one section, toggle a checkbox, or set or remove one
frontmatter field. Read the note with read-note first: every operation requires
the Last-Modified and Read-Hash it returns. The version before each edit is kept
in the vault's .trash and named in the result. A section is a heading line and
everything under it up to the next heading of the same or higher level, so its
sub-sections are part of it. replace-section keeps the heading line and replaces
everything beneath it, sub-sections included, with content; it cannot change the
heading itself, so to rename a heading use replace. delete-section removes the
heading line and everything beneath it, sub-sections included. A line of only #
characters is not a heading, so a section runs through it and both operations
remove it with the rest. append, prepend and replace-section write content in
the note's own line ending (CRLF or LF). set-frontmatter-field sets the
frontmatter field named by field (any field except tags, which add-tags,
remove-tags and rename-tag own) to value, a string, number or boolean, creating
the frontmatter block or the field if missing; remove-frontmatter-field removes
it, and is a no-op if there is nothing to remove. Both need the hash of a
read-note frontmatter read, or of a whole-note read. Use read-note with
operation outline to see a note's headings.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Filename including .md extension. |
| `folder` | string | no | Optional vault-relative folder. |
| `operation` | string | yes | Edit operation. replace-section: replace everything under the heading (sub-sections included), keeping the heading line. delete-section: remove the heading line and everything under it. set-frontmatter-field and remove-frontmatter-field: set or remove the frontmatter field named by field. One of `append`, `prepend`, `replace`, `replace-section`, `delete-section`, `toggle-checkbox`, `set-frontmatter-field`, `remove-frontmatter-field`. |
| `content` | string | no | Content to apply (append/prepend/replace/replace-section). For replace-section this is the new body only: content that starts with the heading line is refused. |
| `heading` | string | no | Exact heading text to match, without the leading # characters (replace-section/delete-section only). |
| `field` | string | no | Frontmatter key, letters, digits, _ and - only, any field except tags (set-frontmatter-field and remove-frontmatter-field only). |
| `value` | any | no | Scalar value to set: a string, number or boolean (set-frontmatter-field only). |
| `taskText` | string | no | Exact checkbox text after the [ ]/[x] marker (toggle-checkbox only). |
| `checked` | boolean | no | Explicit checkbox state (toggle-checkbox only); omit to flip the current state. |
| `occurrence` | integer | no | Disambiguates when heading/taskText matches more than once (1-based). |
| `expectedMtime` | string | yes | The Last-Modified value from read-note; the edit is refused if the note has changed since. |
| `expectedHash` | string | yes | The Read-Hash value from read-note. replace needs the hash of a whole-note read. replace-section and delete-section take the hash of a read of that heading, or of the whole note. toggle-checkbox takes the hash of a section that contains the checkbox, or of the whole note. append and prepend take the hash of the whole note or of any one section. set-frontmatter-field and remove-frontmatter-field take the hash of a frontmatter read, or of the whole note. |

## `delete-note`

Title: Delete note

Delete a note, moving it to .trash by default.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Filename including .md extension. |
| `folder` | string | no | Optional vault-relative folder. |
| `permanent` | boolean | no | If true, permanently delete instead of trashing. |
| `expectedMtime` | string | no | Optional ISO 8601 mtime from a prior read-note, list-notes or list-files call; the delete is refused if the note has changed since. |

## `move-note`

Title: Move note

Move or rename a note, rewriting all vault-wide wikilinks to the old path.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Source filename including .md extension. |
| `folder` | string | no | Optional source vault-relative folder. |
| `newFilename` | string | yes | Destination filename including .md extension. |
| `newFolder` | string | no | Optional destination vault-relative folder. Omit it to keep the file in its current folder (a rename); pass an empty string to move it to the vault root. |
| `expectedMtime` | string | no | Optional ISO 8601 mtime from a prior read-note, list-notes or list-files call; the move is refused if the source note has changed since. |

## `create-file`

Title: Create file

Create a new file of any type (an image, a PDF, a .md note) from base64-encoded
content. A .md note must be valid UTF-8; to write text you have composed,
create-note is simpler. Fails if the file already exists; list-files shows what
is there. The whole file travels as base64 text in the call, so use it for small
files only: for a large file use upload-file (get-setup-status says how to set
it up).

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Filename including extension. |
| `folder` | string | no | Optional vault-relative folder. |
| `content` | string | yes | Base64-encoded file content. |

## `fetch-file`

Title: Fetch file

Create a new file of any type by downloading a URL server-side, so the client
only needs to send a URL rather than the full file content. A .md note must be
valid UTF-8. Fails if the file already exists; list-files shows what is there.
The URL must be http(s) and resolve to a public address.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Filename including extension. |
| `folder` | string | no | Optional vault-relative folder. |
| `url` | string | yes | http(s) URL to download. |
| `maxBytes` | integer | no | Optional override for the maximum response size in bytes (default from server config). |
| `timeoutMs` | integer | no | Optional override for the request timeout in milliseconds (default from server config). |

## `upload-file`

Title: Upload file

Reserve a one-time URL for uploading a file (a PDF, an image) to the vault
without sending its contents through the model. Give the destination, the file's
size in bytes and its SHA-256, both computed with a tool such as `wc -c` and
`sha256sum`, never by hand. The result is a URL and a ready-to-run command:
`curl --fail-with-body -sS -T <file> <url>`. The URL works for ONE request only,
for a few minutes, and only from the machine that called this tool; if the
upload fails for any reason, call this tool again for a new URL. The server
checks the received file against the declared size and hash and puts it in the
vault only if both match, otherwise it discards it. A note (.md) can be uploaded
too, if it is valid UTF-8: use this for a large or generated note that is
already on disk, and create-note for text you have written yourself. Fails if
the destination already exists; list-files shows what is there. If the
upload-file skill is installed, use its upload-file.sh script, which does the
hashing and the curl call for you; get-setup-status says how to install it. This
needs a shell and curl. If the client refuses to run the command, the user can
allow it for Claude Code with a permission rule, Bash(sh \<path of the skill's
upload-file.sh\> \*), in permissions.allow of ~/.claude/settings.json, written
the way the command appears when it is refused. For a small file, create-file
needs no curl.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Filename including extension. |
| `folder` | string | no | Optional vault-relative folder. |
| `size` | integer | yes | Size of the file in bytes (for example from `wc -c`). |
| `sha256` | string | yes | SHA-256 of the file as 64 hexadecimal characters (for example from `sha256sum`). |

## `replace-file`

Title: Replace file

Replace a file that is already in the vault (a PDF, an image) with a new version
from the local disk, without sending its contents through the model. It works
like upload-file: give the new file's size and SHA-256 (from `wc -c` and
`sha256sum`, never by hand) and you get a one-time URL and a `curl` command. It
also needs to know which version is being replaced: expectedSha256 and
expectedMtime of the file in the vault, both from a prior read-file call (its
sha256 and Last-Modified lines). The reservation is refused if the vault file
does not match them, and the check is made again when the file arrives, so a
file that someone changed in between is never overwritten; read it again and
retry. The server checks the received file against the declared size and hash
and, only if all of that matches, puts it in place and moves the old version to
.trash, from where it can be restored. The file must already exist (list-files
finds it; to add a new one use upload-file); a file under denyBinaryPaths cannot
be replaced; a new file identical to the current one is refused. The URL works
for ONE request only, for a few minutes; if the upload fails for any reason,
call this tool again for a new URL. If the replace-file skill is installed, use
its replace-file.sh script, which does the hashing and the curl call for you;
get-setup-status says how to install it. This needs a shell and curl.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Filename of the file to replace, including extension. |
| `folder` | string | no | Optional vault-relative folder. |
| `size` | integer | yes | Size of the NEW file in bytes (for example from `wc -c`). |
| `sha256` | string | yes | SHA-256 of the NEW file as 64 hexadecimal characters (for example from `sha256sum`). |
| `expectedSha256` | string | yes | SHA-256 of the file in the vault that is being replaced, from read-file. |
| `expectedMtime` | string | yes | ISO 8601 mtime of the file in the vault that is being replaced, from the Last-Modified line of read-file, or from list-notes or list-files. |

## `read-file`

Title: Read file

Read a file of any type (e.g. a PDF) from the vault and return it to the client
as an embedded base64 resource. A .md note is returned too, as its raw bytes,
but read-note is better for a note: it returns text and can read one section. To
find a file, call list-files (give extension, for example pdf, to narrow the
list). Claude Desktop chat shows only images from this result and silently drops
a PDF or other non-image file (claude.ai chat is reported to do the same);
Claude Code reads any file, so if only the text line comes back for a non-image
file, tell the user to use a code mode chat instead of retrying. The result also
gives the file's sha256 and Last-Modified, which replace-file takes as
expectedSha256 and expectedMtime (a file over the limit is refused, but the
refusal gives both). Fails if the file is larger than the configured limit or
its path is read-protected. A large file (several MB) that has not been read
recently can make the client report a timeout such as "The operation timed out"
on the first call even though the server is still working and the next call is
fast: if that happens, call the tool again, up to twice, and only then tell the
user it failed. The read-file skill checks which surface you are on before
reading; if it is not in your skill list, call get-setup-status.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Filename including extension. |
| `folder` | string | no | Optional vault-relative folder. |

## `move-file`

Title: Move file

Move or rename a file of any type. For a .md note it rewrites the wikilinks that
point at it, as move-note does; for any other file it rewrites the embeds that
point at it. A note cannot be renamed to another file type or the reverse: use
move-note for that. list-files finds the file to move.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Source filename including extension. |
| `folder` | string | no | Optional source vault-relative folder. |
| `newFilename` | string | yes | Destination filename including extension. |
| `newFolder` | string | no | Optional destination vault-relative folder. Omit it to keep the file in its current folder (a rename); pass an empty string to move it to the vault root. |
| `expectedMtime` | string | no | Optional ISO 8601 mtime from a prior read-note, list-notes or list-files call; the move is refused if the source file has changed since. |

## `delete-file`

Title: Delete file

Delete a file of any type (a .md note too, as delete-note does), moving it to
.trash by default.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Filename including extension. |
| `folder` | string | no | Optional vault-relative folder. |
| `permanent` | boolean | no | If true, permanently delete instead of trashing. |
| `expectedMtime` | string | no | Optional ISO 8601 mtime from a prior read-note, list-notes or list-files call; the delete is refused if the file has changed since. |

## `find-backlinks`

Title: Find backlinks

Find all notes that link to or embed a given note or file. Returns sorted
vault-relative paths.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `filename` | string | yes | Target filename including extension. |
| `folder` | string | no | Optional vault-relative folder of the target. |

## `resolve-wikilink`

Title: Resolve wikilink

Resolve a wikilink target string (e.g. the "folder/note" portion of
[[folder/note#heading|alias]]) to the vault-relative file(s) it points to. Zero
results means it doesn't resolve; more than one means it's ambiguous.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `target` | string | yes | Raw wikilink target string, without [[ ]], heading, or alias. |

## `create-folder`

Title: Create folder

Create a new folder (and any missing parents) in the vault.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `folder` | string | yes | Vault-relative path for the new folder. |

## `search-vault`

Title: Search vault

Search vault notes by content, filename, or both (case-insensitive). Content
results include line numbers.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `query` | string | yes | Search query. |
| `searchType` | string | no | What to search (default content). One of `content`, `filename`, `both`. |
| `path` | string | no | Optional vault-relative path to scope the search. |

## `add-tags`

Title: Add tags

Add tags to notes in frontmatter and/or inline body content.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `files` | array of string | yes | Vault-relative note paths. |
| `tags` | array of string | yes | Tags to add. |
| `location` | string | no | Where to add tags (default: frontmatter). One of `frontmatter`, `content`, `both`. |
| `expectedMtime` | object | no | Optional map of vault-relative path to ISO 8601 mtime; checked for every listed file before any file is written (all-or-nothing). |

## `remove-tags`

Title: Remove tags

Remove tags from notes in frontmatter and/or inline body content.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `files` | array of string | yes | Vault-relative note paths. |
| `tags` | array of string | yes | Tags to remove. |
| `location` | string | no | Where to remove tags (default: frontmatter). One of `frontmatter`, `content`, `both`. |
| `expectedMtime` | object | no | Optional map of vault-relative path to ISO 8601 mtime; checked for every listed file before any file is written (all-or-nothing). |

## `rename-tag`

Title: Rename tag

Rename a tag throughout the entire vault (frontmatter and inline content).

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `oldTag` | string | yes | Tag to rename. |
| `newTag` | string | yes | New tag name. |

## `query-graph`

Title: Query graph

Ask a natural-language question against a vault's graphify knowledge graph.
Errors clearly if that vault has no graph built.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name. |
| `question` | string | yes | Natural-language question to ask the graph. |

## `batch`

Title: Batch

Run one operation on many files in one call. operation names the tool
(move-note, create-note or fetch-file) and items lists the arguments of each
call, without vault. Multiple operations on the same file are not accepted: if
two items name the same file, a move's destination included, the whole batch is
refused and nothing is done. Items run in order, each with the same checks as a
single call, and every item gets a result; one that fails does not undo the
others. A batch with more items than batchMaxItems (100 by default) or larger
than batchMaxBytes (10 MB by default) is refused, and the error states both
caps.

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `vault` | string | yes | Vault name, for every item. |
| `operation` | string | yes | The tool every item calls. One of `move-note`, `create-note`, `fetch-file`. |
| `items` | array of object | yes | One object per call: the arguments the tool named by operation takes, without vault. |
| `stopOnError` | boolean | no | Stop at the first item that fails, reporting the rest as not attempted (default false). |

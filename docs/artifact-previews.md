# Desktop artifact previews

Repeated references to the same file in a reply produce one artifact. The desktop
work panel also uses the resolved canonical path to merge files across replies and
subtasks, including Windows case, separator and short-path aliases. Files with the
same name in different directories remain separate artifacts.
Updating a file refreshes its existing work-panel entry. Path-only records and
later canonical resolutions share the same entry, so adding a canonical path or
replacing a file does not leave a second row behind.

The desktop artifact sidebar renders Markdown locally with headings, tables, lists,
links, images and task lists. Markdown video syntax (`![clip](demo.mp4)`) renders a
playback element instead of a broken image, and heading fragments in local links
resolve after the document finishes rendering. It also supports footnotes, KaTeX mathematics using
`$…$`, `$$…$$`, `\(…\)` and `\[…\]`, and syntax highlighting for recognized fenced
code languages. Code copy and wrapping remain available. Unknown languages and
code blocks over 50,000 characters remain plain code. Raw HTML is escaped; trusted
TeX commands and external-resource commands are disabled. Mermaid is not included.

Markdown renders in top-level blocks and hands each accumulated chunk (about
48 KiB) back to the event loop, and the preview appends that chunk as it
arrives. One very long paragraph is flushed as its own chunk, so the panel is
no longer held for the whole document render. Stale output is discarded when
another file opens or the preview closes. Bare file names stay literal; `www.`
hosts, bare domain names, e-mail addresses, `mailto:` and explicit web or local
file links become clickable.

Desktop previews read up to 100 MiB (104,857,600 bytes) of text. Plain text,
code, logs and JSONL have no separate line limit. Files above 20 MiB open
read-only in 512 KiB chunks. Markdown, HTML and JSON above that threshold
show their source text. A notice appears when the file exceeds 100 MiB.
The system app can open the complete file.

Plain text previews from 512 KiB use virtual scrolling. Only nearby lines
are rendered. Very long lines are split into display rows, while links to a
source line still use the original line number. Switching files stops pending
reads. Reopen a file if it changes on disk during loading.

Files open in browse mode. Choose **Edit** in the preview header to load the
bundled Monaco editor with line numbers, syntax highlighting for supported
languages, and find and replace. It runs locally and does not require VS Code.
Use it to edit the source of a writable UTF-8 text file up to 20 MiB,
including Markdown and HTML. Camellia saves to the original file about
one second after you stop typing, without leaving the editor. Use **Save**
(`Ctrl+S` on Windows/Linux, `Cmd+S` on macOS) to save immediately, or **Preview**
to save and return to the rendered view. Closing the preview, opening another
file, returning Home or quitting also saves pending edits. If the file changed
on disk, Camellia keeps your draft and does not overwrite the external edit.
A UTF-8 BOM is retained, and newlines use the first line-ending style in the
original file. Truncated files, non-UTF-8 files,
binary previews and protected app data (including saved discussion attachments)
cannot be edited here. Files in a discussion's work folder can still be edited.

Markdown math uses the same delimiter parser as desktop chats and discussions:
`$...$`, `$$...$$`, `\(...\)` and `\[...\]`. Escaped dollars such as
`\text{\$5}` stay inside the expression; formulas in code remain literal.
KaTeX scripts, styles and fonts are bundled locally on both desktop targets.

## LaTeX code blocks

Chat blocks whose language is `latex`, `tex` or `ltx` get a formula button in the
code header. It renders the block with the bundled KaTeX build in the desktop
renderer, so no LaTeX distribution (`pdflatex`, `latexmk`, MiKTeX, TeX Live) or
compiler process is needed. `\begin{equation}…\end{equation}` is accepted by
unwrapping the environment into a display formula, whole `\begin{document}`
documents are reduced to their body after the preamble and title commands are
dropped, and blank-line separated formulas render as separate blocks. Every block
is capped at 20,000 characters and 200 blocks. A formula KaTeX cannot parse shows
its parse error with the original source instead of failing the message, and
pasted `array` preambles using `=` are normalized because KaTeX requires column
specifiers there. TeX is only interpreted as math: `trust` and macro expansion
limits stay in place, so `\href`, `\includegraphics` or `\write18` cannot run
anything. This is not LaTeX typesetting — documents, floats, tables, references,
citations, fonts and page layout are not produced.

CSV and TSV files open as tables with a first-row header toggle, case-insensitive
search and 100-row pages. Enter a page number to jump directly to it. The table
shows up to 1,000,000 data rows and 200 columns within the 100 MiB text limit.
The optional header is separate from the row limit. Camellia indexes record
offsets in batches and builds cells for the current page on demand. Quoted
delimiters, escaped quotes and multiline fields are supported. Parsing warnings
are shown without executing cell contents.

JSON files open as collapsible trees. Expanding a node loads 100 children at a
time. Search matches keys/paths and primitive values, returns at most 100 results,
and scans at most 20,000 nodes with a depth limit of 50. Limits are indicated in
the interface. Invalid or size-truncated JSON falls back to the available text
with an explicit notice. JSONL remains a text preview.

## Word and Excel previews

DOCX and legacy `.doc` files also support paragraph editing. Choose **Edit** and
Camellia lists each non-empty paragraph as a text field; saving replaces the text
of the paragraphs you changed and leaves numbers, pictures, charts, headers,
footnotes and every other package part untouched. Formatting inside a paragraph
(bold, italic, colour, alignment) is preserved, but a paragraph that mixes several
formatting runs collapses to the formatting of its first run, and Word's own
pagination is not recalculated in the preview. This is text editing, not a full
word processor: you cannot add, delete or reorder paragraphs, change styles, or
edit tables structurally.

`report.docx` is edited in place: only `word/document.xml` is rewritten, every
other ZIP entry keeps its original bytes, and an external change made since the
preview opened is detected and refused instead of overwritten. Legacy `.doc` is an
OLE2 binary whose text offsets live in a piece table and formatting runs that only
Word can recalculate safely, so Camellia hands a private copy to an installed
Microsoft Word through a small COM bridge, saves it back in the original `.doc`
format, then swaps it into place. That path requires Windows, Microsoft Word and
Python with `pywin32`; without them the document remains readable but read-only.
The paragraph list used for saving is always the one Word reports, so table cells
and empty paragraphs cannot shift an edit onto a neighbouring paragraph. Listing
that list starts a hidden Word process, so it happens only when you choose
**Edit**, never while the preview loads; closing Word and reopening the file
cancels the pending edit token.

When Word is available, `.doc` also gets a layout-faithful preview: Camellia asks
Word for a temporary OOXML copy and runs it through the normal DOCX renderer, so
pictures, theme colours and tables appear instead of plain text. That copy is
cached per file version in the system temp directory and removed on quit. Without
Word the bounded OLE2 reader still supplies the text preview, and the panel says
which reason applied.

Paragraphs that contain an inline picture or a page break are listed read-only,
because Word represents each as a control character and replacing that row
would delete the picture. The UI, the main process and the COM bridge all refuse
such a save.

When Microsoft Word and the COM bridge are available on Windows, DOCX opens from
a read-only PDF snapshot exported by Word. That preserves Word's fonts, automatic
pagination, line breaking and page count. The snapshot is cached per file
version in the system temp directory, served through the same tokenized preview
scheme as other local preview assets, and removed on quit; the original document
is never modified. Without Word, the local `docx-preview` renderer supplies
document styles, tables, pictures, headers/footers, footnotes/endnotes and
explicit or saved page breaks. It does not implement Word's automatic pagination
engine, all fields or all floating layouts, and a document whose fonts are only
aliases recognized by Word can reflow differently. Embedded fonts and HTML
altChunks are disabled. The archive is size-checked and rebuilt without external
relationships or active payloads. HTML rendering runs in an opaque-origin
sandbox: only nonce-authorized bundled scripts may run, network access and nested
frames are blocked, and document links cannot navigate. Rendering errors provide
a system-app fallback message.

Comments remain available through a separate, on-demand local render. The panel
shows a comment count when `word/comments.xml` contains annotations, and the
toggle renders the document with `docx-preview` comment popovers while leaving
the Word PDF snapshot intact. This keeps the default view layout-exact and
avoids Word's reviewed-print layout, which reduces the page to make room for
balloons. The comment view is a reading aid, not a second pagination engine:
line breaks and automatic pagination can differ from the Word snapshot.

Saving a DOCX also invalidates its PDF snapshot; the panel recreates it before
returning to Preview. Paragraphs carrying a comment anchor are read-only in the
text editor: replacing a whole paragraph's direct text runs would leave the
comment range in place but empty, silently detaching the review note from the
text it refers to. Edit other paragraphs, then reopen the document to review
the refreshed snapshot. The packaged app serves the Python bridge from
`app.asar.unpacked`; the ASAR rule must keep matching it or installed builds
silently fall back to HTML.

XLSX now provides a worksheet selector, merged cells, row heights, column widths,
hidden rows/columns, alignment and frozen row/column positioning. Cells without
explicit alignment follow Excel's General rule (numbers and dates right, text
left, booleans and errors centered) and sit at the cell bottom; `sheetFormatPr`
default column widths and row heights are honored, so dense sheets keep Excel's
compact metrics. Font size, underline and strikethrough are rendered, and
`val="0"` boolean font properties no longer enable bold or italic. Cell colours
resolve `rgb`, `theme` (via `xl/theme/theme1.xml` with per-channel `tint`
mixing) and the `indexed` legacy palette. Per-cell borders from `<borders>`
render each side's line style and colour. Hidden and veryHidden sheets are left
out of the worksheet list entirely. Sheets that carry drawings, pictures or OLE
objects get a short "charts and images are not shown" note instead of silently
dropping them. Number formatting uses SSF, including custom formats and
1900/1904 date systems. Formula results are taken from the file cache; formulas
are never evaluated. Up to 30 worksheets and the first 300 row positions / 50
columns are previewed, with a notice when data lies beyond the limits. Charts,
conditional formatting, pivot tables and precise print layout remain unsupported;
text longer than a non-wrapping cell is clipped instead of spilling into empty
neighbors.

Legacy `.xls` workbooks use the same worksheet view. Because they are BIFF/OLE2
binaries rather than ZIP archives, a small in-process reader walks the compound
file and decodes shared strings, LABEL/LABELSST text, NUMBER, RK/MULRK, BOOLEAN,
cached FORMULA results, number formats, bold/italic/underline/strikeout fonts
with their point sizes, cell fill and alignment (including General alignment
defaults), per-side border line styles and palette colours, merged ranges,
column widths, row heights and frozen panes. BOUNDSHEET visibility hides hidden
and strongly hidden sheets, and sheets carrying MSODRAWING/OBJ records get the
same charts-and-images placeholder note. The same 30 worksheet / 300 row / 50
column limits apply, and unsupported containers fall back to the system-app
message.

## Presentation previews

PPTX slides are rendered as positioned HTML without scripts or network access.
The previewer resolves the theme colour scheme and master colour map, then applies
the layout and master decoration that a slide inherits, skipping the empty
placeholder prompts that PowerPoint stores for editing. Group shapes, connectors,
tables, charts and pictures are drawn with their
own relationship set, so a master or layout picture can never borrow a slide's
image. Placeholder geometry, text styles and bullet levels cascade from master to
layout to shape, font autofit scaling is honored, and theme fills, gradients,
colour transforms, rotation, flips, picture crops, dashed strokes, rounded-corner
radii and custom vector paths are approximated. PNG, JPEG, GIF, WebP, BMP, SVG and
TIFF media are inlined; EMF/WMF media cannot be decoded and appear as a labelled
placeholder instead of a broken image. Up to 100 slides are previewed;
animations, transitions, SmartArt, OLE objects, media playback, speaker notes and
precise text metrics remain unsupported. PowerPoint equations stored as OMML are
converted to native MathML; PowerPoint's plain-text fallback is used when an
equation cannot be rendered.

PPTX charts use the embedded chart cache to draw local SVG columns, bars,
stacked and percent-stacked bars and columns, lines, scatter plots, pies and
single-ring doughnuts. The preview never opens a linked workbook. Cartesian
plots support linear and logarithmic axes, calendar spacing and tick intervals,
formatted ticks, axis crossings, major gridlines, axis titles, automatic and
explicit series markers, dashed lines and error bars
(fixed, percentage, custom cached ranges, standard deviation and standard error).
Stacked bars anchor error intervals to the cumulative endpoint. Smooth line
and scatter segments use cubic interpolation and respect missing-data gaps.
Segments are clipped to the plot while visible edge markers stay whole.
Side legends wrap when space permits. Shortened labels keep both ends of
the name and expose the full name on hover. Cached data supports linear,
logarithmic, exponential, power, polynomial and moving average trendlines
on unstacked Cartesian charts. Mixed chart types, unsupported fits and charts above 12 series
use a scrollable data table. The table preserves missing values by index and
reports truncation above 32 series or 256 points per series. Axis intervals,
curve interpolation, legend placement, number formats and data labels are approximate.

The chart checks are manual. Run `node --test tests/slide-chart-manual.cjs`
and `python tests/slide-reference-ui.py` to check the 18-slide reference at two
viewport widths. The optional native comparison uses PowerPoint on Windows
and writes a standalone HTML report and regional measurements. The last
five slides check crossings, legends, marker shapes, mirrored text,
date columns, stacked errors, smooth curves, wrapped Chinese paragraphs,
display units, point labels, minor gridlines and linear regression.

## HTML previews

HTML/HTM opens as an interactive preview with a selector for static preview or
source text and a reload button. Inline JavaScript, event handlers, canvas and
in-page controls run in an opaque-origin iframe sandbox. The iframe has no app
bridge or parent DOM access; top navigation, popups, downloads and form submission
are not granted. API requests, external scripts, workers and nested frames are
blocked by CSP. External images/styles/fonts are also blocked; self-contained
HTML is recommended. Relative stylesheets, images, fonts and classic scripts load
through a bounded local preview protocol. Each preview receives an unguessable
token scoped to the opened page's folder and its subfolders; an existing page
`<base>` is preserved and rebased onto that token. This keeps an opaque sandbox
from inheriting Chromium's file-URL cross-origin restrictions. Pages needing a
development server, CDN scripts, authentication or backend APIs are not
equivalent to a full browser. Switching to static/source or closing the preview
discards the current iframe. Static mode disables scripts. For a navigable
localhost development server and page annotations, use the separate
[project preview browser](design/project-browser.md).

This aligns interactive HTML and source switching with the official file-preview
description at https://developers.openai.com/codex/artifacts-viewer; the public
documentation does not specify the implementation or exact network permissions.
The current page is titled “Work with files” for the ChatGPT desktop app, and
distinguishes it from Codex CLI, which has no visual file preview.

No LibreOffice installation is required. Mermaid and optional PDF conversion
remain separate future phases.

Legacy `.doc` and `.ppt` files are OLE2 compound binaries rather than ZIP
archives, so they cannot be parsed the way `.docx`/`.pptx` are. Each has a
dedicated in-process reader instead. Word 97-2003 (`.doc`) decodes the FIB
header and the CLX piece table, then reads the compressed 8-bit and uncompressed
UTF-16 text runs, so body paragraphs and table cells render as text and tables;
bold/italic, images and exact pagination are not reproduced. PowerPoint 97-2003
(`.ppt`) walks the `PowerPoint Document` record tree, groups the slide
containers, and lists each slide's readable text; layout, themes and images are
not reproduced. Both keep the `document` kind, so artifact ordering and the
remote file list are unchanged, and unsupported containers fall back to the
system-app message.

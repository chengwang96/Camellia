# Attachment references in the desktop composer

The editor is the attachment list. Picking or dropping any supported file
inserts an editable label at the caret, whether or not that format has a
preview. Labels replace selected text and can be inserted again from the
editor's own copy.
Video attachments show a play control on their labels; it opens the video in
the preview panel.

Draft and sent labels contain a thumbnail or file icon and a short name. The
internal number stays in the saved text and engine prompt, but it is not shown
in the label. Hover an image attachment to see its picture; a file that cannot
be shown as an image exposes its path instead. In a draft, hovering a label
replaces its icon with a remove button; clicking that button removes the file
itself. In a sent message, click anywhere in a label to open that specific file
in the preview panel; it also accepts Enter and Space. Long names ellipsize
without moving the icon off the text baseline.

The transcript shows attachment labels only where the body references them.
It does not add a separate attachment tray below the message, including for a
file-only send. That keeps the sent transcript compact; the editor still shows
every draft attachment.

## Removing and restoring

- Backspace or Delete next to a label removes the file as well as the label.
  Removing a selection that contains the whole label removes the attachment.
- The hover remove button removes the file and every reference to it. Draft
  numbers close up in order. For example, when file 2 is removed, every
  reference to file 3 becomes a reference to file 2.
- The editor's undo shortcut restores removed files, numbers and text.
- A sent message keeps its own numbering. Older messages with gaps are valid.

## Storage and engine prompt

Each draft file has an attachment ID. When the list changes, references resolve
against the old list and then take their numbers from the new list by ID.
Two files with the same name remain distinct. A queued message returned to an
occupied draft has its references shifted by the existing attachment count.

The editor represents a label as one non-editable element. The backing textarea,
saved text and engine prompt use `[Attachment #N]` so an existing draft can
round-trip without storing HTML. The engine prompt includes all paths once,
including files that have no reference in the body.

```text
Use [Attachment #1] as the target.

[Attachment #1] (image; inspect its contents directly) D:/work/target.png
[Attachment #2] D:/work/notes.txt
```

The transcript decorates known references after Markdown rendering. Unknown
numbers and references inside code or links stay literal. A conversation
handoff retains the instruction to read its overview before the full transcript.

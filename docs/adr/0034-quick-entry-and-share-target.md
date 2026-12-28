# ADR 0034 — Quick entry and device share handoff

Proposed in #152 for #110.

The installed Record shortcut opens the native editor in Capture. Classic
retains a lazy four-field sheet that delegates to the existing flight save
and refuses to overwrite an edit or an unsaved form.

An active service worker answers the share POST with an uncached copy of
the native shell. Only the title, text and URL fields enter an escaped
inert textarea, limited to 20,000 characters. Boot removes that element
and replaces the address with the Capture route. A writable session may
review this text in memory. The handoff does not parse, submit, replay or
retain it across sign-in. Without a working service worker the web share
target is unavailable. A cached shell supports static offline review.

No offline write queue for server archives is introduced. Reverting the
manifest, worker and intake changes disables sharing without data migration.

# Staff media

Status: shipped (#3319)

`/staff/media`, a row of the **Content** panel (`media.manage`: staff, admin, site moderator). Lists current event posters and band media (gallery, hero, avatar, rider, stage plot) beside files removed in the last 30 days (`media_removal`), newest first, with who removed each, when, and the date the sweep may delete it. Filters `?source=cmc|bands` and `?state=attached|removed` stay in the URL. Private-bucket keys (withheld posters, receipts) are never listed: they belong to moderation and finance. Reads go through `getMediaLibrary` (`src/lib/remote/media.remote.ts`) and `listMediaLibrary` (`src/lib/server/media/media-library-service.ts`).

## Restore and remove

Each row has one action, in `src/lib/components/actions/`:

- **Remove** (attached rows) detaches the usage through `removeAttachment`, so it writes `media_removal` and the file keeps its 30 days. Audit action `media.removed`.
- **Restore** (removed rows, parent still present) re-attaches the file to the slot recorded in `media_removal` (`restoreRemoval`) and deletes the removal row. Audit action `media.restored`.

Both are `form()` remotes (`removeMedia`, `restoreMedia`) that call `requireCapability('media.manage')` first, then validate. Each row builds its own instance with `.for(id)`.

A restore over a filled single-image slot (`singleImageSlots`: poster, avatar, cover, logo, hero, rider, stage plot) warns and records, and does not refuse ([workflow gates](../../../development/conventions.md#workflow-gates)): the confirm says a file already in the slot is removed, the replaced file is recorded as a removal in the same `db.batch` so it is kept 30 days, and the audit row carries its id as `replacedMediaId`. A gallery file goes after the existing ones. A restore whose event or band was deleted is refused, because there is nothing to attach to.

There is no purge: the sweep deletes a file once its retention ends, and the moderation takedown still deletes inline.

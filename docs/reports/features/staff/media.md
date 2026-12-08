# Staff media

Status: read-only page (#3319); restore and remove to follow

`/staff/media`, a row of the **Content** panel (`media.manage`: staff, admin, site moderator). Lists current event posters and band media (gallery, hero, avatar, rider, stage plot) beside files removed in the last 30 days (`media_removal`), newest first, with who removed each, when, and the date the sweep may delete it. Filters `?source=cmc|bands` and `?state=attached|removed` stay in the URL. Private-bucket keys (withheld posters, receipts) are never listed: they belong to moderation and finance. Reads go through `getMediaLibrary` (`src/lib/remote/media.remote.ts`) and `listMediaLibrary` (`src/lib/server/media/media-library-service.ts`).

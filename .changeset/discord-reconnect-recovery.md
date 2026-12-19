---
"vlc-rpc": patch
---

Discord Rich Presence keeps trying to reconnect until Discord returns. The wait between attempts starts at five seconds and grows to one minute. You can still reconnect immediately. The app shares a single login across requests and keeps a working connection when Discord rejects an activity.

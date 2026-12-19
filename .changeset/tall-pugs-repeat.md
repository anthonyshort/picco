---
"@picco-agent/core": minor
---

Send images with a turn. `TurnOptions.images` carries base64 images through to Pi's prompt command, so a session run, a structured run and a one-shot run can all show the model a picture beside the message text. Picco keeps no copy of the bytes.
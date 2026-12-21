---
"@picco-agent/core": minor
---

Keep the first result a structured turn accepted. A worker that submits twice is still told to stop, but the turn now finishes with the result it already took instead of being refused. A turn that ends without a valid result rejects with the new `StructuredOutputMissingError`, so a host can tell that the model answered without submitting and act on it.
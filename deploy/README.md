# Production settings

One file per service, with placeholders only. They are templates to copy from, and no service reads them. How and where to enter the values: [deployment guide](../docs/operations/deployment.md).

| File | For |
|---|---|
| `api.env.example` | Railway service `api` |
| `worker.env.example` | Railway service `worker` |
| `web.env.example` | Vercel project, Production environment |

**Never write a real value into these files.** `USER`, `PASSWORD`, `CLUSTER` and `example` are placeholders. A test checks that the files stay valid and that they hold nothing else.

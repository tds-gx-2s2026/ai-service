# AI Service

## Purpose and ownership

Explorar answers questions about posts the caller can see. Verificar checks claims against web sources.
The service has no database. Read application data only through the Post and Identity APIs.
Keep all tools read-only. The service must never publish a post or a reply.

## Authentication and security

- Delegate JWT validation to Identity's `POST /auth/validate` before opening the SSE stream. Revalidate the session before sending the result.
- Forward the caller's Bearer token to Post so Post can enforce visibility. Keep the caller's token and private posts out of verification workers.
- Use the AWS SDK credential chain. In EKS, use IRSA through `ai-service-sa`. Never embed AWS credentials in code or images.
- Prompts and results go only to Langfuse, with emails and @usernames masked. Never log prompts, JWTs, request bodies or response bodies.

## Execution limits

Explorar allows 4 model calls per request including retries, 3 tools per model round and 45 seconds overall. See `LIMITS` in `src/explore/agent.ts`.
Verificar allows up to 3 claims and 40 seconds per request. Each worker has 25 seconds, 4 model calls, 2 tools per round, 2 searches and 2 page reads.
Notas allows 2 model calls without tools, 25 seconds per draft (28 s per request), one draft and at most 3 attempts per verification. The only write ai-service makes is creating a draft through post-service's internal drafts route.
Agree on limit changes with the team before editing them. Keep the code, tests and mode documentation in sync.

## Testing

Use Node.js 20.19 or later. Install dependencies with `npm ci` and run the suite with `npm test`.
Vitest requires 85% for statements, branches, functions and lines under `src/`, excluding `src/main.ts`.
Run all three checks before finishing.

```sh
npm run lint
npm run build
npm run test:coverage
```

## Definition of Done

Meet the issue's acceptance criteria, verify the affected behavior and pass the checks above.
Update the README or mode guide when setup, configuration or the HTTP contract changes.

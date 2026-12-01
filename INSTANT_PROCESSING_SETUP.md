# Auto-process Bale XLSB reports immediately (Azar 1405)

## Why reports took hours

GitHub Actions `schedule` is best effort. Despite the configured cron every five minutes, real runs may be delayed for hours. The previous Worker already attempted `workflow_dispatch` when a file arrived, but it silently fell back to cron if its Cloudflare `GITHUB_ACTIONS_TOKEN` secret was missing.

## New behavior

1. A manager sends a new `.xlsb` in the bot's private chat.
2. The Worker records it in D1 and **immediately** calls GitHub's `workflow_dispatch` with the narrowly scoped secret. A success response means GitHub accepted the request; it does not mean file parsing is already complete.
3. Cloudflare also runs a **one-minute Cron Trigger** and retries an older pending report if the initial dispatch was dropped. The D1 lease suppresses unnecessary dispatches for 180 seconds per report.
4. A single processor run atomically chooses the **latest** queued cumulative report. Once a newer report passes validation and is saved, older still-pending reports are marked `superseded`, preserving historical result integrity and cutting wasted processing time.
5. Re-sending the identical Bale file does not create duplicates; a still-pending report can request a retry.
6. The manager can send `وضعیت پردازش` privately to see whether the token is configured, the queue size and the last report status.

## Required one-time secret setup (MANDATORY)

**A working GitHub token is required.** A Cloudflare Cron Trigger by itself cannot authenticate to GitHub. Do not copy tokens into GitHub source code, Bale messages, or ChatGPT.

1. GitHub → https://github.com/settings/personal-access-tokens/new → create a **fine-grained Personal Access Token** with repository access restricted to `mehdimaleki509020/Rekord-mehr-bot`, and **Actions: Read and write** permission. Set a practical expiration and rotate before expiry.
2. Cloudflare → Workers & Pages → `rekord-mehr-bot` → Settings → Variables and Secrets → **Add** → type **Secret**, name **`GITHUB_ACTIONS_TOKEN`**, value **the PAT**. Save and deploy the secret. Preserve the existing Bale token and D1 binding.
3. In the Bale bot's **private chat**, send `وضعیت پردازش`. Confirm `اتصال فوری GitHub: ✅ تنظیم شده`.
4. Send a new cumulative Azar `.xlsb` and confirm receipt says the GitHub request was sent. After the workflow finishes, the bot will send `✅ گزارش آذر پردازش و جایگزین شد`.

Cloudflare Cron Trigger changes can take up to 15 minutes to propagate; **on-upload dispatch does not depend on Cron propagation**. The report's processing may still take minutes for large XLSB files or slow Bale file downloads, even though its execution request starts immediately.

## Security and integrity

- Secret is stored only in Cloudflare's encrypted Worker Secret store; no token is committed to source control.
- GitHub Actions processing continues to use short-lived GitHub OIDC tokens to authenticate to the Cloudflare Worker. Do not weaken existing processor authentication.
- Archived Aban data and Azar payout rules are unchanged.
- Failed file parsing retains the previous successful snapshot; no premature deletion of past sales.
- Without `GITHUB_ACTIONS_TOKEN`, immediate execution is **NOT** active; GitHub's unreliable `schedule` continues only as a last resort.

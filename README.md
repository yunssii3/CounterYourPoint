# CounterYourPoint

Argue with a stranger, 1v1, text only.

- **Trending tab:** a short list of topics you control. People tap the side they want to argue and get matched with someone on the *other* side.
- **Open chat tab:** people type any topic and get matched with someone who typed the same or a similar one.
- Chat ends -> back to the topic page. Skip, End and Report buttons in every chat.
- 18+ checkbox before anyone can join, plus Rules, Terms and Privacy pages (`public/rules.html`, `terms.html`, `privacy.html`).

## Privacy design

- Chat messages pass through the server's memory and are **never written to disk**. When a chat ends, the other person's screen blurs and then clears.
- **IP addresses are never stored.** While someone is connected, only a one-way, secret-keyed scramble of the IP is kept in memory.
- **Reports** save the last 30 messages, both screen names, the topic and the reported person's scrambled IP. Dismissing a report deletes all of it immediately. Unreviewed reports delete themselves after 7 days.
- **Bans** keep only the scrambled IP. You can remove a ban from the admin page.
- The admin page shows counts only (chats started/ended, searching, per topic) plus reports waiting for review.

## Run it on your computer

1. Install Node.js (the "LTS" version) from https://nodejs.org
2. Open a terminal inside this folder and run:
   ```
   npm install
   npm start
   ```
3. Open http://localhost:3000 in your browser.
4. To test it by yourself, open a **second tab**, tick the 18+ box and pick a different screen name. Choose opposite sides on the same trending topic and you'll be matched.

The terminal prints an **admin link**. Keep it private.

## Things you control

| What | Where |
|---|---|
| Trending topics and their two sides | `topics.json` |
| Masked words | `badwords.txt` |
| Public contact email on the legal pages | `public/config.js` |
| Reports, bans, counts | the admin link |

Each topic in `topics.json` looks like this:
```json
{ "id": "college", "title": "Is college worth it?", "sides": ["Worth it", "Not worth it"] }
```
`id` just needs to be unique and never changes. Title and side names are what people see.

## Settings (environment variables on Render)

| Name | What it does |
|---|---|
| `ADMIN_KEY` | The secret in your admin link. |
| `IP_SECRET` | Secret used to scramble IPs. Keep it the same, or saved bans stop matching. Never put it in GitHub. |
| `DEBUG_XFF` | Leave empty. Only used to double-check how the host reports visitors. |

## Notes on the free plan

- The site sleeps after 15 minutes with nobody on it, and wakes in about a minute.
- Saved reports and bans live on a temporary disk that is erased whenever the site restarts or redeploys. Lasting bans need a paid disk or database.
- Counts reset on every restart.

## Run the tests

```
npm test
```

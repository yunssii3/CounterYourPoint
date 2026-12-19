# Counterpoint (working title)

Argue with a stranger, 1v1, text only.

- **Trending tab:** a short list of topics you control. People tap the side they want to argue and get matched with someone on the *other* side.
- **Open chat tab:** people type any topic and get matched with someone who typed the same or a similar one.
- Chat ends -> back to the topic page. Skip, End and Report buttons in every chat.

## Run it on your computer

1. Install Node.js (the "LTS" version) from https://nodejs.org
2. Unzip this folder, open a terminal inside it, and run:
   ```
   npm install
   npm start
   ```
3. Open http://localhost:3000 in your browser.
4. To test it by yourself, open a **second tab** (or a phone on the same wifi using your computer's address) and pick a different screen name. Pick opposite sides on the same trending topic and you'll be matched.

The terminal also prints an **admin link**. Keep it private.

## Things you control

| What | Where |
|---|---|
| Trending topics and their two sides | `topics.json` (saves take effect right away, no restart) |
| Masked words | `badwords.txt` (restart after editing) |
| Most-typed topics, live queue, reports with chat transcripts | the admin link printed in the terminal |
| Name of the app | search for "Counterpoint" in `public/index.html` and `public/app.js` |

Topics in `topics.json` appear most-active first, so keep it to the 5 to 10 you want shown.

Each topic looks like this:
```json
{ "id": "college", "title": "Is college worth it?", "sides": ["Worth it", "Not worth it"] }
```
`id` just needs to be unique and never changes. Title and side names are what people see.

## How matching works

- Trending: same topic, opposite sides. Longest waiter gets picked first.
- Open chat: typed topics are lowercased, punctuation and filler words ("the", "is", "should", "vs", "better than") are dropped, plurals are folded, and two topics match if they share most of their key words. "Pineapple on pizza" matches "pizza pineapples".
- After a chat ends, those two people won't be re-matched for 5 minutes.
- Report ends the chat, saves the last 30 messages for you to review in admin, and blocks that pair for as long as the server is running.

## Run the tests

```
npm test
```

## Before real strangers use it (not needed to experiment)

This is a prototype. To put it online you'd still want:

- Hosting that supports WebSockets (Render, Railway, Fly.io) plus HTTPS
- An 18+ confirmation and a short terms/rules page
- A bigger banned-words list and a way to ban repeat offenders (right now blocks reset when the server restarts)
- Reports and the most-typed list live in the `data/` folder, so use hosting with a persistent disk, or move them to a database

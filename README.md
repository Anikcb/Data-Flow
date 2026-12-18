# Data-Flow

An interactive website for learning SQL, PostgreSQL, MongoDB and Redis, where you can watch your own code run.

## Why this application

When you learn databases, you usually write a query and get a result. What happened in between stays hidden. If the result is wrong, it is hard to tell which part of the query caused it. Joins, grouping and aggregation pipelines are difficult for exactly this reason: you have to imagine the steps.

Data-Flow makes those steps visible. You write the code, submit it, and see what the database did with each row or document: which ones were filtered out, which ones were joined, how groups were formed and how the final result was built.

The idea is simple: **it is easier to understand a query when you can see the data flow through it.**

## How it works

### For the learner

1. **Read** a short tutorial. Its code examples can be played too.
2. **Write** code to solve the question in the lesson.
3. **Submit** it. The answer is checked, and you are told what is wrong if it does not pass.
4. **Watch** your code run step by step. You can play, pause, and go back or forward.

For example, this query plays as `FROM` → `WHERE` → `GROUP BY` → `SELECT` → `ORDER BY`, which is the order a database works in, not the order you write it in:

```sql
SELECT genre, SUM(stock) AS copies
FROM books
WHERE price < 25
GROUP BY genre
ORDER BY copies DESC;
```

There are 39 lessons, from beginner to intermediate:

| Course | Lessons | Topics |
| ------ | ------- | ------ |
| SQL | 14 | Filtering, sorting, grouping, joins, subqueries, window functions, indexes, transactions |
| PostgreSQL | 8 | Types, `RETURNING`, upserts, arrays, JSON, `DISTINCT ON`, `LATERAL` joins, text search |
| MongoDB | 10 | Finding, updating, nested data, aggregation, `$lookup`, indexes |
| Redis | 7 | Keys, counters, hashes, lists, sets, leaderboards, caching |

You can learn without an account. With an account, your progress and answers are saved. A teacher account can see every learner's progress and submitted answers.

### Behind the scenes

1. Your code runs in the browser against a small sample database. The SQL course uses real SQLite, and the PostgreSQL course uses real PostgreSQL, through [PGlite](https://pglite.dev). Both run inside the browser. MongoDB and Redis are simulated and cover the common commands.
2. The engine splits the code into its steps and records the data at each one. The animation is drawn from that recorded data, so it always shows your own code.
3. The answer is checked by running the lesson's solution on the same data and comparing the two.
4. If you are signed in, the server checks the answer again before saving it.

| Folder | What is in it |
| ------ | ------------- |
| `src/content` | The lessons, questions and sample data |
| `src/engine` | Runs the code, records the steps and checks answers |
| `src/ui` | The pages, the editor and the animation |
| `server` | Accounts, saved progress and the teacher page |
| `tests` | Tests for the engines, the server and every lesson |

## How to run it

You need [Node.js](https://nodejs.org) 22.13 or newer. You do not need to install any database.

```bash
git clone https://github.com/Anikcb/Data-Flow.git
cd Data-Flow
npm install
npm run dev
```

Then open http://localhost:5173.

To run the tests:

```bash
npm test
```

To build the final version and run it at http://localhost:3000:

```bash
npm run build
npm start
```

### Managing accounts

Create the account in the app first, then use its name here:

```bash
npm run user -- teacher NAME    # make NAME a teacher
npm run user -- learner NAME    # make NAME a learner again
npm run user -- password NAME   # give NAME a temporary password
```

Accounts and answers are stored in the `data` folder. Back it up if people use the site.

### Putting it online

Use a host that runs Node and provides HTTPS, and set these variables:

| Variable | Meaning |
| -------- | ------- |
| `HTTPS=1` | Send the sign-in cookie over HTTPS only. Always set this on a public site |
| `HOST` | Address to listen on. The default, `127.0.0.1`, accepts only this computer |
| `PORT` | Port to listen on. Default `3000` |
| `DATA_DIR` | Where accounts are stored. Default `data` |
| `BEHIND_PROXY=1` | Set it only if a proxy adds the `X-Forwarded-For` header |

## License

[MIT](LICENSE)

import type { Course } from './types'

const seed = `
SET site:name "Pixel Arena"
SET visits 41
HSET player:1 name Noor level 7 coins 120
HSET player:2 name Sam level 3 coins 45
RPUSH queue:match Sam Iris
SADD online Noor Sam Iris
SADD guild:owls Noor Iris Kai
ZADD scores 310 Noor 180 Sam 265 Iris
`

export const redis: Course = {
  track: 'redis',
  name: 'Redis',
  blurb: 'A very fast store that lives in memory. Every key holds a data structure made for one job.',
  dataset: 'An online game: players, queues, guilds and scores.',
  seed,
  lessons: [
    {
      id: 'strings', title: 'Keys and values', level: 'beginner', summary: 'SET, GET, EXISTS, DEL',
      body: [
        'Redis is a giant dictionary kept in memory. You store a value under a **key**, and get it back by that key.',
        { code: 'SET motd "Double coins today"\nGET motd' },
        'There are no tables and no queries. You need to know the key, so people use patterns such as `player:1` or `session:abc`.',
        { h: 'Checking and removing' },
        { code: 'EXISTS motd\nGET motd\nDEL site:name\nGET site:name' },
        'A missing key gives `(nil)`, which means “nothing here”. `SET` overwrites without asking; add `NX` to write only if the key is new.',
      ],
      task: 'Store the value `desert` under the key `map:current`, then read it back.',
      starter: '',
      solution: 'SET map:current desert\nGET map:current',
      hints: ['Write one command per line.', 'SET takes the key and then the value.'],
      check: { compare: 'both', uses: [{ pattern: '\\bget\\b', message: 'The value is stored. Now read it back with GET.' }] },
    },
    {
      id: 'counters', title: 'Counters', level: 'beginner', summary: 'INCR, INCRBY, DECRBY',
      body: [
        'If a value looks like a whole number, Redis can do sums with it.',
        { code: 'INCR visits\nINCRBY visits 10\nDECR visits' },
        { h: 'Why not read, add and write?' },
        'Two programs could both read 41, both add one, and both write 42. One visit would be lost. `INCR` does the whole job in one **atomic** step, so every visit counts.',
        'A key that does not exist counts as 0, so you never have to set a counter up first.',
        { code: 'INCR kills:today\nINCR kills:today' },
      ],
      task: 'A match just ended. Add 5 to the counter `visits`, and add 1 to a new counter called `matches:played`.',
      starter: '',
      solution: 'INCRBY visits 5\nINCR matches:played',
      hints: ['INCRBY takes the key and the amount.', 'You do not need to create matches:played first.'],
      check: { compare: 'state', uses: [{ pattern: '\\bincr', message: 'The numbers are right, but use INCR and INCRBY, so no update is lost when two programs write at once.' }] },
    },
    {
      id: 'hashes', title: 'Hashes', level: 'beginner', summary: 'HSET, HGET, HINCRBY',
      body: [
        'A **hash** stores several fields under one key. It suits an object such as a player.',
        { code: 'HSET player:3 name Iris level 5 coins 80\nHGET player:3 level\nHGETALL player:3' },
        'You can read or change one field without touching the others. With a JSON string, you would have to rewrite all of it.',
        { code: 'HINCRBY player:1 coins 30\nHSET player:1 level 8' },
      ],
      task: 'Player 2 wins a duel. Add 15 to the `coins` of `player:2`, and set their `level` to 4.',
      starter: 'HINCRBY ',
      solution: 'HINCRBY player:2 coins 15\nHSET player:2 level 4',
      hints: ['HINCRBY takes the key, the field and the amount.', 'HSET takes the key, the field and the new value.'],
      check: { compare: 'state' },
    },
    {
      id: 'lists', title: 'Lists as queues', level: 'beginner', summary: 'RPUSH, LPOP, LRANGE',
      body: [
        'A **list** keeps items in order. You can add or remove at either end very quickly.',
        { code: 'RPUSH queue:match Noor\nLPOP queue:match\nLRANGE queue:match 0 -1' },
        'Adding on the right and taking from the left makes a **queue**: first in, first out. Adding and taking on the same side makes a **stack**.',
        '`LRANGE` reads without removing. Positions start at 0, and `-1` means the last item.',
        { h: 'Keeping only the latest' },
        { code: 'LPUSH news "Map updated" "Server restarted" "New season"\nLTRIM news 0 1' },
      ],
      task: 'Kai and then Noor join the end (right) of `queue:match`. Then take the player who has waited longest off the front (left).',
      starter: '',
      solution: 'RPUSH queue:match Kai Noor\nLPOP queue:match',
      hints: ['RPUSH can add several items, in the order you write them.', 'LPOP takes from the left.'],
      check: { compare: 'both' },
    },
    {
      id: 'sets', title: 'Sets', level: 'intermediate', summary: 'SADD, SISMEMBER, SINTER',
      body: [
        'A **set** holds unique members in no particular order. Adding the same member twice changes nothing.',
        { code: 'SADD online Kai Noor\nSISMEMBER online Kai\nSCARD online' },
        { h: 'Comparing sets' },
        { list: ['`SINTER a b`: members in both.', '`SUNION a b`: members in either.', '`SDIFF a b`: members in `a` but not in `b`.'] },
        { code: 'SDIFF guild:owls online' },
        'The server does the comparison, so you do not have to send both sets to your program.',
      ],
      task: 'Kai comes online: add Kai to the set `online`. Then list everyone who is in `guild:owls` **and** online.',
      starter: 'SADD ',
      solution: 'SADD online Kai\nSINTER guild:owls online',
      hints: ['“In both” is an intersection: SINTER.', 'SINTER takes the names of both sets.'],
      check: { compare: 'both', uses: [{ pattern: '\\bsinter\\b', message: 'Let Redis compare the two sets with SINTER.' }] },
    },
    {
      id: 'sorted-sets', title: 'Leaderboards', level: 'intermediate', summary: 'ZADD, ZINCRBY, ZRANGE',
      body: [
        'A **sorted set** gives every member a score and keeps members in score order at all times. It is the classic way to build a leaderboard.',
        { code: 'ZADD scores 290 Kai\nZRANGE scores 0 -1 WITHSCORES' },
        '`ZRANGE` goes from low to high. Add `REV` for high to low.',
        { code: 'ZINCRBY scores 100 Sam\nZRANGE scores 0 1 REV WITHSCORES\nZREVRANK scores Sam' },
        'With a million players, finding a rank still takes only about twenty steps. Sorting a table for each request would be far slower.',
      ],
      task: 'Add 60 points to the score of `Iris` in `scores`. Then read the top two players, highest first, with their scores.',
      starter: '',
      solution: 'ZINCRBY scores 60 Iris\nZRANGE scores 0 1 REV WITHSCORES',
      hints: ['The order is ZINCRBY key amount member.', 'Positions 0 to 1 are the top two. Add REV and WITHSCORES.'],
      check: { compare: 'both', ordered: true },
    },
    {
      id: 'caching', title: 'Caching with expiry', level: 'intermediate', summary: 'EX, EXPIRE, TTL',
      body: [
        'The most common use of Redis is as a **cache**: keep the answer to a slow question for a short time, so you do not have to ask again.',
        'Give a key a lifetime with `EX` and a number of seconds. Redis deletes it when the time is up.',
        { code: 'SET cache:top10 "Noor,Iris,Sam" EX 60\nTTL cache:top10' },
        { h: 'The usual pattern' },
        { list: ['Look in Redis first.', 'If the key is there, use it. This is a **hit**.', 'If not, ask the main database, then store the answer with an expiry. This is a **miss**.'] },
        { code: 'GET cache:player:1\nSET cache:player:1 "Noor, level 7" EX 300\nGET cache:player:1' },
        'A short lifetime keeps data fresh; a long one saves more work. You can also `DEL` the key as soon as the real data changes.',
        { h: 'Locks' },
        '`SET lock:shop 1 NX EX 10` succeeds only if nobody holds the lock, and frees it after 10 seconds even if your program crashes.',
      ],
      task: 'Cache the value `sunny` under `cache:weather` so that it expires after 120 seconds. Then check how many seconds it has left.',
      starter: '',
      solution: 'SET cache:weather sunny EX 120\nTTL cache:weather',
      hints: ['Put EX 120 at the end of the SET command.', 'TTL shows the time left.'],
      check: { compare: 'both', uses: [{ pattern: '\\bttl\\b', message: 'The value is cached. Now check the time left with TTL.' }] },
    },
  ],
}

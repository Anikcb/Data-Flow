import { randomBytes } from 'node:crypto'
import { hashPassword } from './auth'
import { openStore } from './db'

const [action, name] = process.argv.slice(2)
const help = 'Usage:\n  npm run user -- teacher NAME    let NAME see everyone\'s submissions\n  npm run user -- learner NAME    take that back\n  npm run user -- password NAME   give NAME a new temporary password'
if (!name || !['teacher', 'learner', 'password'].includes(action)) { console.log(help); process.exit(1) }
const store = openStore()
const user = store.userByName(name)
if (!user) { console.error(`There is no account called "${name}".`); process.exit(1) }
if (action === 'password') {
  const temporary = randomBytes(9).toString('base64url')
  store.setPassword(user.id, await hashPassword(temporary))
  store.endSessions(user.id)
  console.log(`New password for ${user.name}: ${temporary}\nAsk them to change it on their account page.`)
} else {
  store.setRole(user.id, action as 'teacher' | 'learner')
  console.log(`${user.name} is now a ${action}.`)
}
store.close()

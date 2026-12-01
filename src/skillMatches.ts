export interface SkillOption { id: string; description: string }

function score(skill: SkillOption, query: string) {
  const id = skill.id.toLowerCase()
  if (id === query) return 0
  if (id.startsWith(query)) return 1
  if (id.includes(query)) return 2
  const initials = id.split(/[^\p{L}\p{N}]+/u).map(word => word.charAt(0)).join('')
  if (initials.startsWith(query)) return 3
  let pos = 0
  for (const char of query) {
    const found = id.indexOf(char, pos)
    if (found < 0) return skill.description.toLowerCase().includes(query) ? 6 : Infinity
    pos = found + char.length
  }
  return 4 + pos / (id.length + 1)
}

export function skillMatches(skills: SkillOption[], query: string) {
  if (!query) return skills
  const needle = query.toLowerCase()
  return skills.map(skill => ({ skill, score: score(skill, needle) }))
    .filter(match => Number.isFinite(match.score))
    .sort((a, b) => a.score - b.score || a.skill.id.localeCompare(b.skill.id))
    .map(match => match.skill)
}

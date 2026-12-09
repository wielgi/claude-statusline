// Panel w prawym pasku Orki: sesje Claude ze wszystkich worktree — kontekst, kiedy wygaśnie cache
// i podpowiedź, jak oszczędzać tokeny. Dane i teksty składa worker (`sessions.list`), panel tylko
// je układa. Bez kroku budowania: Orca zdejmuje typy i kompiluje JSX przy ładowaniu.
import {
  atom,
  Badge,
  Box,
  EmptyState,
  Heading,
  IconButton,
  List,
  ListItem,
  plugin,
  Progress,
  read,
  RelativeTime,
  Row,
  set,
  Stack,
  Text,
  type PanelContext,
} from 'orca'

type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
type Session = {
  key: string
  title: string
  model: string
  lastAt: number
  pct: number | null
  badge: string
  ctxTone: Tone
  tokens: string
  ctxText: string
  tip: { text: string; tone: Tone } | null
  terminalId: string | null
  cacheText: string
  cacheTone: Tone
}
type Group = {
  workspaceId: string
  name: string
  branch: string | null
  project: string | null
  current: boolean
  sessions: Session[]
}
type Data = {
  labels: { title: string; empty: string; emptyHint: string; current: string; refresh: string }
  updatedAt: number
  groups: Group[]
}

const EVERY_MS = 30_000
const data = atom<Data | null>(null)
const error = atom<string | null>(null)

async function load(): Promise<void> {
  try {
    set(data, (await plugin.request('sessions.list')) as Data)
    set(error, null)
  } catch (e) {
    set(error, e instanceof Error ? e.message : String(e))
  }
}

async function focus(workspaceId: string, terminalId?: string | null): Promise<void> {
  try {
    await plugin.request('sessions.focus', { workspaceId, terminalId: terminalId || '' })
  } catch (e) {
    set(error, e instanceof Error ? e.message : String(e))
  }
}

export function setup(ctx: PanelContext): void {
  void load()
  const timer = setInterval(() => void load(), EVERY_MS)
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
}

// Sesja: tytuł z procentem kontekstu, pasek kontekstu, tokeny, model, ostatnia odpowiedź i cache,
// a gdy jest powód — krótka porada (pełna jest w dymku paska stanu). Cała karta jest klikalna:
// przenosi do terminala z sesją, a gdy sesja działa w czacie Orki (bez terminala) — do jej worktree.
function SessionCard({ s, g }: { s: Session; g: Group }) {
  return (
    <Box border radius="sm" gap="none">
      <List label={s.title}>
        <ListItem onPress={() => focus(g.workspaceId, s.terminalId)}>
          <Box gap="none">
            {/* Tytuł się skraca, procent zawsze mieści się w karcie. */}
            <Box direction="row" gap="xs" align="center">
              <Box grow minWidth={0}>
                <Text size="xs" muted truncate>
                  {s.title}
                </Text>
              </Box>
              <Box shrink={false}>
                <Badge tone={s.ctxTone}>{s.badge}</Badge>
              </Box>
            </Box>
            {s.pct != null ? <Progress label={s.ctxText} labelHidden value={Math.min(100, s.pct)} /> : null}
            <Row justify="between" gap="xs" align="center">
              <Text size="xs" muted truncate>
                {s.tokens} · {s.model} · <RelativeTime at={s.lastAt} format="short" muted />
              </Text>
              <Text size="xs" tone={s.cacheTone}>
                {s.cacheText}
              </Text>
            </Row>
            {/* Linia porady jest zawsze (pusta, gdy nie ma porady), żeby karty miały jedną wysokość
                i lista nie skakała, gdy porada się pojawia albo znika. */}
            <Text size="xs" tone={s.tip ? s.tip.tone : 'neutral'} truncate>
              {s.tip ? s.tip.text : '\u00a0'}
            </Text>
          </Box>
        </ListItem>
      </List>
    </Box>
  )
}

// Nagłówek jak w panelu Projects: nazwa worktree wyróżniona, gałąź pod nią przygaszona; tytuły sesji
// w kartach są mniejsze i szare, żeby się z nią nie zlewały. Nagłówek nie jest klikalny — przełącza
// karta sesji, a nagłówek prowadziłby w to samo miejsce.
function GroupHeader({ g, labels }: { g: Group; labels: Data['labels'] }) {
  return (
    <Box direction="row" gap="xs" align="center" paddingX="xs">
      <Box grow minWidth={0}>
        <Text size="sm" weight="semibold" truncate>
          {g.name}
        </Text>
        {/* Linia gałęzi zawsze — nagłówki mają jedną wysokość. */}
        <Text size="xs" muted truncate>
          {g.branch || '\u00a0'}
        </Text>
      </Box>
      {g.current ? (
        <Box shrink={false}>
          <Badge tone="accent">{labels.current}</Badge>
        </Box>
      ) : null}
    </Box>
  )
}

function GroupView({ g, labels }: { g: Group; labels: Data['labels'] }) {
  return (
    <Stack gap="xs">
      <GroupHeader g={g} labels={labels} />
      {g.sessions.map((s) => (
        <SessionCard key={s.key} s={s} g={g} />
      ))}
    </Stack>
  )
}

export default function Panel() {
  const d = read(data)
  const err = read(error)
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading level={3}>{d ? d.labels.title : 'Claude'}</Heading>
        <IconButton icon="refresh" label={d ? d.labels.refresh : 'Refresh'} size="sm" variant="ghost" onPress={load} />
      </Row>
      {err ? (
        <Text size="xs" tone="danger">
          {err}
        </Text>
      ) : null}
      {d && d.groups.length === 0 ? <EmptyState icon="layers" title={d.labels.empty} description={d.labels.emptyHint} /> : null}
      {d ? d.groups.map((g) => <GroupView key={g.workspaceId} g={g} labels={d.labels} />) : null}
    </Stack>
  )
}

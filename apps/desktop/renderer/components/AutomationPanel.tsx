import { useEffect, useRef, useState } from 'react'
import { checks, defaults, schedule, validate, type Budget, type Control, type Draft, type Panel, type Request, type Rule, type Trigger } from '@lcode/automation'
import { describe, propose } from '@lcode/tool-automation'
import { getLocale, t } from '../i18n/index.ts'
import { appearance } from '../store/appearance.ts'
import { Glyph } from './WorkspaceArt.tsx'
import '../styles/automation.css'

const names = { manual: '手动', once: '指定时间', calendar: '每周 / 每天', interval: '固定间隔', file: '文件变化', commit: 'Git 提交', after: '任务完成后' }
const states = { enabled: '已启用', paused: '已暂停', trial: '试运行', completed: '已完成', revoked: '已撤销', review: '待核实',
  running: '运行中', failed: '失败', unknown: '待核实', cancelled: '已取消', blocked: '已阻止' }
const budgets: Record<keyof Budget, string> = { perDay: '每天次数', perMonth: '每月次数', calls: '每次调用上限', timeoutSeconds: '超时（秒）', days: '有效天数' }
const commands: Record<Control,string> = { run: '运行一次', pause: '暂停', resume: '恢复', revoke: '撤销授权', cancel: '停止运行', review: '已核实结果' }
const stamp = (at: number) => new Date(at).toLocaleString(getLocale(), {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
const local = (at: number) => new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0,16)
const initial = (workspace = ''): Draft => ({
  workspace, name: '', trigger: { kind:'calendar', time:'18:00', days:[1,2,3,4,5] }, action: { kind:'summary' }, budget: defaults,
})
const request = (input: Request) => window.lcode.automation(input, {
  locale: getLocale(), theme: document.documentElement.dataset.theme ?? '', accent: appearance().accent,
})

function condition(kind: string): Trigger {
  switch (kind) {
    case 'once': return { kind, at: Date.now() + 3600000 }
    case 'commit': case 'manual': return { kind }
    case 'interval': return { kind, minutes: 60 }
    case 'file': return { kind, path: '' }
    case 'after': return { kind, rule: '' }
    default: return initial().trigger
  }
}

export function AutomationPanel({ close }: { close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const [data, setData] = useState<Panel>()
  const [selected, select] = useState('')
  const [error, setError] = useState('')
  const [busy, lock] = useState(false)
  const [sentence, write] = useState('')
  const [draft, set] = useState<Draft>(initial)
  const update = (patch: Partial<Draft>) => set(d => ({ ...d, ...patch }))
  const revision = useRef(0)
  useEffect(() => {
    ref.current?.showModal()
    let live = true
    const refresh = async () => {
      const seq = revision.current
      try {
        const panel = await request({ op: 'list' })
        if (!live || seq !== revision.current) return
        setData(panel)
        set(d => !d.workspace && panel.workspaces[0] ? { ...d, workspace: panel.workspaces[0] } : d)
      } catch (e) { if (live) setError(String(e)) }
    }
    void refresh()
    const timer = setInterval(refresh, 3000)
    return () => { live = false; clearInterval(timer) }
  }, [])
  const act = async (req: Request) => {
    lock(true)
    setError('')
    revision.current++
    try {
      if ('draft' in req) validate(req.draft)
      const panel = await request(req)
      setData(panel)
      const added = panel.rules.find(r => !data?.rules.some(prev => r.id === prev.id))
      if ('draft' in req && added) select(added.id)
    } catch (e) { setError(String(e).replace(/^Error: .*?Error: /, '')) }
    finally { revision.current++; lock(false) }
  }
  const edit = (rule?: Rule) => {
    set(rule ? { name: rule.name, workspace: rule.workspace, action: rule.action, trigger: rule.trigger, budget: rule.budget }
      : initial(draft.workspace))
    write('')
    setError('')
    select('')
  }
  const chosen = data?.rules.find(r => r.id === selected)
  const { trigger: tr, action } = draft
  const key = action.kind === 'summary' ? 'summary' : action.kind === 'check' ? action.command : [action.id, action.version, action.name].join('/')
  const next = schedule(tr, Date.now(), Date.now(), true)
  const change = (trigger: Trigger) => update({ trigger })
  const label = (r: Rule) => r.last && (r.status === 'completed' || r.last.status === 'running') ? r.last.status : r.status
  return <dialog ref={ref} className="auto-panel" aria-labelledby="auto-title" onCancel={close}
    onClick={e => { if (e.target === ref.current) close() }}>
    <div className="auto-grid">
      <aside>
        <h2 id="auto-title"><Glyph name="automation" size={20}/>{t('自动化')}</h2>
        <button className="btn primary" onClick={() => edit()}>＋ {t('新建自动化')}</button>
        <div className="auto-list">
          {data?.rules.map(rule => <button key={rule.id} aria-current={rule.id === selected}
            onClick={() => { select(rule.id); setError('') }}>
            <strong>{rule.name}</strong>
            <small data-status={label(rule)}>{t(states[label(rule)])} · {t(names[rule.trigger.kind])}</small>
          </button>)}
          {data && !data.rules.length && <p>{t('创建后，任务会显示在这里。')}</p>}
        </div>
        {data && <div className="auto-prefs">
          <small>{data.owner ? t('本机调度中') : t('由其他进程调度')}</small>
          <label><input type="checkbox" checked={data.background} disabled={busy}
            onChange={e => void act({op:'background', enabled:e.target.checked})}/>{t('关闭窗口后保留在托盘')}</label>
          {data.canLogin && <label><input type="checkbox" checked={data.login} disabled={!data.background || busy}
            onChange={e => void act({op:'login', enabled:e.target.checked})}/>{t('登录 Windows 时启动')}</label>}
        </div>}
      </aside>
      <section>
        <header><h2>{chosen?.name ?? t('新建自动化')}</h2>
          <button className="auto-close" aria-label={t('关闭')} onClick={close}>×</button>
        </header>
        {(error || data?.fault) && <p role="alert">{error || data?.fault}</p>}
        {chosen ? <Details rule={chosen} data={data!} edit={() => edit(chosen)} busy={busy}
          control={command => void act({ op:'control', command, id:chosen.id })} /> :
        <>
          <div className="auto-body">
            <div className="auto-sentence">
              <input value={sentence} onChange={e => write(e.target.value)} aria-label={t('描述自动化')}
                placeholder={t('例如，每个工作日 18:00 汇总项目变更')}/>
              <button className="btn" disabled={!sentence.trim()} onClick={() => {
                try { set(propose(sentence, draft.workspace, data?.actions)); setError('') }
                catch (e) { setError(String(e)) }
              }}>{t('填入表单')}</button>
            </div>
            <p>{t('本地解析，不调用模型。核对后再启用。')}</p>
            <div className="auto-fields">
              <label>{t('任务名称')}<input maxLength={80} placeholder={t('例如，工作日报')} value={draft.name} onChange={e => update({name:e.target.value})}/></label>
              <label>{t('可信工作区')}<select value={draft.workspace} onChange={e => update({ workspace:e.target.value,
                ...(tr.kind === 'after' && {trigger:condition('after')}) })}>
                {!data?.workspaces.length && <option value="">{t('请先在设置中信任工作区')}</option>}
                {data?.workspaces.map(path => <option key={path}>{path}</option>)}
              </select></label>
              <label>{t('触发条件')}<select value={tr.kind} onChange={e => change(condition(e.target.value))}>
                {Object.entries(names).map(([k,v]) => <option value={k} key={k}>{t(v)}</option>)}
              </select></label>
              {tr.kind === 'once' && <label>{t('本地时间')}<input type="datetime-local" value={tr.at ? local(tr.at) : ''}
                onChange={e => change({ ...tr, at: +new Date(e.target.value) })}/></label>}
              {tr.kind === 'interval' && <label>{t('间隔分钟')}<input type="number" min={1} value={tr.minutes}
                onChange={e => change({ ...tr, minutes: +e.target.value })}/></label>}
              {tr.kind === 'after' && <label>{t('上游任务')}<select value={tr.rule} onChange={e => change({ ...tr, rule:e.target.value })}>
                <option value="">{t('请选择')}</option>
                {data?.rules.filter(r => r.workspace === draft.workspace && r.status !== 'revoked')
                  .map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select></label>}
              {tr.kind === 'file' && <label>{t('项目相对路径')}<input placeholder="README.md" value={tr.path} onChange={e=>change({...tr,path:e.target.value})}/></label>}
              {tr.kind === 'calendar' && <label>{t('本地时间')}<input type="time" value={tr.time} onChange={e=>change({...tr,time:e.target.value})}/></label>}
            </div>
            {tr.kind === 'calendar' && <div className="auto-week">
              {[1,2,3,4,5,6,0].map(i => <button key={i} aria-pressed={tr.days.includes(i)}
                onClick={() => change({ ...tr, days:tr.days.includes(i)?tr.days.filter(n=>n!==i):[...tr.days,i] })}>
                {t(['周日','周一','周二','周三','周四','周五','周六'][i]!)}</button>)}
            </div>}
            <label>{t('执行动作')}<select value={key} onChange={e => {
              const val = e.target.value
              const cmd = checks.find(c => c === val)
              const p = data?.actions.find(x => [x.id,x.version,x.name].join('/') === val)
              update({ action: cmd ? {kind:'check',command:cmd} : p ? {kind:'plugin',id:p.id,version:p.version,name:p.name,input:''} : {kind:'summary'} })
            }}>
              <option value="summary">{t('今日提交与工作区变更摘要')}</option>
              {checks.map(c => <option key={c} value={c}>{t('项目检查')} · {c}</option>)}
              {data?.actions.map(p => <option key={p.id+'/'+p.name} value={[p.id,p.version,p.name].join('/')} disabled={!!p.unavailable}>
                {p.id} · {p.name} · {p.unavailable || p.description}</option>)}
            </select></label>
            {action.kind === 'plugin' && <label>{t('插件输入')}<input value={action.input} maxLength={1024}
              onChange={e=>update({action:{...action, input:e.target.value}})}/></label>}
            <h3>{t('运行限制')}</h3>
            <div className="auto-limits">{(Object.keys(budgets) as (keyof Budget)[]).map(k => <label key={k}>{t(budgets[k])}
              <input type="number" min={1} value={draft.budget[k]} onChange={e=>update({ budget:{...draft.budget,[k]:+e.target.value} })}/></label>)}
            </div>
            <p>{t('只在本机运行。退出应用且没有 CLI 调度进程时，计划将暂停。')}</p>
          </div>
          <footer><small>{next ? t('下次运行') + ' · ' + stamp(next) : describe(tr)}</small>
            <button className="btn" disabled={!data || busy || !draft.workspace} onClick={() => void act({op:'trial',draft})}>{t('试运行')}</button>
            <button className="btn primary" disabled={!data || busy || !draft.workspace} onClick={() => void act({op:'enable',draft})}>{t('启用自动化')}</button>
          </footer>
        </>}
      </section>
    </div>
  </dialog>
}

function Details({ rule:r, data, edit, busy, control }: {
  rule:Rule; data:Panel; edit:()=>void; busy:boolean; control:(op:Control)=>void
}) {
  const runs = data.runs.filter(run=>run.rule===r.id)
  const next = r.status === 'enabled' && schedule(r.trigger,r.since,Date.now(),true)
  const cmd = (op: Control) => <button className="btn" disabled={busy} onClick={()=>control(op)}>{t(commands[op])}</button>
  return <>
    <div className="auto-body">
      <div className="auto-summary">
        <strong data-status={r.status}>{t(states[r.status === 'completed' && r.last ? r.last.status : r.status])}</strong> · {describe(r.trigger)}
        <p>{r.workspace}</p>
        <p>{[...r.scope.plugins,...r.scope.effects].join(' · ')}</p>
        <p>{t('有效期至')} {stamp(r.expires)} · {r.budget.perDay} {t('次 / 天')} · {r.budget.perMonth} {t('次 / 月')}</p>
        {next && <p>{t('下次运行')} · {stamp(next)}</p>}
        {r.blocked && <p role="alert">{r.blocked}</p>}
      </div>
      <h3>{t('运行记录')}</h3>
      {!runs.length && <p>{r.requested ? t('等待调度') : t('暂无运行记录')}</p>}
      {runs.map(run=><details key={run.id} open={run.id===runs[0]?.id}>
        <summary><strong data-status={run.status}>{t(states[run.status])}</strong> · {run.reason} · {stamp(run.started)}</summary>
        <pre>{run.detail}</pre>
        {run.evidence.length > 0 && <pre className="auto-evidence">{run.evidence.join('\n')}</pre>}
      </details>)}
    </div>
    <footer>
      <button className="btn" onClick={edit}>{t('复制为新规则')}</button>
      <span/>
      {r.status !== 'revoked' && r.status !== 'completed' && cmd('revoke')}
      {r.last?.status === 'running' && r.status === 'enabled' && cmd('cancel')}
      {r.last?.status !== 'running' && <>
        {r.status === 'enabled' && <>{cmd('pause')}{cmd('run')}</>}
        {r.status === 'paused' && cmd('resume')}
        {r.status === 'review' && cmd('review')}
      </>}
    </footer>
  </>
}

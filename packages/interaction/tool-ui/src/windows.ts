import { join } from 'node:path'
import type { SubprocessService } from '@lcode/subprocess'
import type { Image, Launch, Snapshot } from './index.ts'

// Fixed host code. Paths and input are JSON over stdin, never interpolated into a shell command.
// Only the process we start can supply controls. Do not fall back to global SendKeys, mouse or desktop capture.
const worker = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
function Read-Request {
  $line=[Console]::ReadLine()
  if ($null -eq $line) { throw 'closed' }
  [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
}
function Reply($value) { [Console]::WriteLine(($value | ConvertTo-Json -Compress -Depth 4)) }
$child=$null
try {
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,System.Drawing
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TargetWindow {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
}
'@
  $request=Read-Request
  $start=New-Object Diagnostics.ProcessStartInfo
  $start.FileName=$request.target
  $start.WorkingDirectory=[IO.Path]::GetDirectoryName($request.target)
  $start.UseShellExecute=$false
  $start.RedirectStandardInput=$true
  $start.RedirectStandardOutput=$true
  $start.RedirectStandardError=$true
  $child=[Diagnostics.Process]::Start($start)
  $child.StandardInput.Close()
  $child.BeginOutputReadLine()
  $child.BeginErrorReadLine()
  $end=[DateTime]::UtcNow.AddSeconds(12)
  do {
    Start-Sleep -Milliseconds 100
    $child.Refresh()
    if ($child.HasExited) { throw 'Target exited' }
    $hwnd=$child.MainWindowHandle
  } until ($hwnd -ne [IntPtr]::Zero -or [DateTime]::UtcNow -ge $end)
  function Assert-Owner {
    [uint32]$ownerId=0
    [void][TargetWindow]::GetWindowThreadProcessId($hwnd,[ref]$ownerId)
    if ($child.HasExited -or $ownerId -ne $child.Id) { throw 'Target window unavailable' }
  }
  Assert-Owner
  $root=[Windows.Automation.AutomationElement]::FromHandle($hwnd)
  $condition=[Windows.Automation.Automation]::ControlViewCondition
  function Snapshot($name,$op) {
    Assert-Owner
    $elements=$root.FindAll([Windows.Automation.TreeScope]::Descendants,$condition)
    if ($elements.Count -gt 2500) { throw 'Too many controls' }
    $found=$null
    $items=New-Object 'Collections.Generic.List[string]'
    $sensitive=$false
    foreach ($el in $elements) {
      $p=$el.Current
      if ($p.ProcessId -ne $child.Id -or $p.IsPassword -or ($p.Name+' '+$p.AutomationId) -match 'password|token|secret|otp|密码|密钥|验证码') {
        $sensitive=$true
        continue
      }
      if ($p.IsOffscreen -or $p.BoundingRectangle.IsEmpty) { continue }
      $key='#'+$p.AutomationId
      if ($items.Count -lt 60) {
        $v=$p.ControlType.ProgrammaticName.Replace('ControlType.','')+' '+$key+' '+$p.Name
        $items.Add($v.Substring(0,[Math]::Min(140,$v.Length)))
      }
      if ($name -and (($name.StartsWith('#') -and $key -ceq $name) -or (!$name.StartsWith('#') -and $p.Name -ceq $name))) {
        if ($op -eq 'click' -and
          !$el.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::IsInvokePatternAvailableProperty) -and
          !$el.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::IsTogglePatternAvailableProperty) -and
          !$el.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::IsSelectionItemPatternAvailableProperty)) { continue }
        if ($op -eq 'fill' -and !$el.GetCurrentPropertyValue([Windows.Automation.AutomationElement]::IsValuePatternAvailableProperty)) { continue }
        if ($null -ne $found) { throw ('Ambiguous target: '+$name) }
        $found=$el
      }
    }
    return @{items=$items.ToArray();el=$found;sensitive=$sensitive}
  }
  Reply @{ready=$true}
  while ($true) {
    $s=Read-Request
    if ($s.op -eq 'close') { break }
    $end=[DateTime]::UtcNow.AddSeconds(4)
    do {
      $view=Snapshot $s.target $s.op
      if ($view.el -or $s.op -notin 'wait','assert' -or [DateTime]::UtcNow -ge $end) { break }
      Start-Sleep -Milliseconds 140
    } while ($true)
    $answer=@{items=$view.items;match=($null -ne $view.el)}
    if ($s.op -in 'click','fill','scroll') {
      Assert-Owner
      $el=$view.el
      if ($s.op -eq 'scroll') { $el=$root }
      if (!$el -or !$el.Current.IsEnabled -or $el.Current.ProcessId -ne $child.Id -or $el.Current.IsPassword) { throw 'Unavailable control' }
      if ($s.op -eq 'click') {
        $pattern=$null
        if ($el.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) { $pattern.Invoke() }
        elseif ($el.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) { $pattern.Toggle() }
        elseif ($el.TryGetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern,[ref]$pattern)) { $pattern.Select() }
        else { throw 'Unsupported click' }
      } elseif ($s.op -eq 'fill') {
        $el.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($s.value)
      } else {
        $amount=if($s.value -eq 'up'){'LargeDecrement'}else{'LargeIncrement'}
        $el.GetCurrentPattern([Windows.Automation.ScrollPattern]::Pattern).Scroll('NoAmount',$amount)
      }
      Start-Sleep -Milliseconds 120
      $answer.items=(Snapshot '').items
    } elseif ($s.op -eq 'screenshot') {
      if ($view.sensitive) { throw 'Sensitive window' }
      $box=$root.Current.BoundingRectangle
      if ($box.Width -gt 3840 -or $box.Height -gt 2160) { throw 'Window too large' }
      $bmp=New-Object Drawing.Bitmap ([int]$box.Width),([int]$box.Height)
      $g=[Drawing.Graphics]::FromImage($bmp)
      $dc=$g.GetHdc()
      try { Assert-Owner; $ok=[TargetWindow]::PrintWindow($hwnd,$dc,2) } finally { $g.ReleaseHdc($dc); $g.Dispose() }
      if (!$ok -or (Snapshot '').sensitive) { throw 'Capture unavailable' }
      $stream=New-Object IO.MemoryStream
      $bmp.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
      $answer.png=[Convert]::ToBase64String($stream.ToArray())
      $bmp.Dispose()
      $stream.Dispose()
    }
    Reply $answer
  }
} catch {
  Reply @{failure=$_.Exception.Message.Substring(0,[Math]::Min(180,$_.Exception.Message.Length))}
} finally {
  if ($child -and !$child.HasExited) { $child.Kill() }
}
`

export function windowsDriver(service: SubprocessService, save: (png: Buffer) => Image): Launch {
  return async (plan, signal) => {
    if (process.platform !== 'win32') throw Error('仅支持 Windows')
    const base = process.env.SystemRoot ?? 'C:\\Windows'
    const command = join(base, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    signal.throwIfAborted()
    const child = await service.spawn({ argv: [command, '-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(worker,'utf16le').toString('base64')],
      cwd: base, env: Object.fromEntries(['SystemRoot','WINDIR','TEMP','TMP','LOCALAPPDATA','APPDATA','USERPROFILE','ProgramData','ProgramFiles','CommonProgramFiles','ComSpec','USERNAME','SystemDrive'].map(k=>[k,process.env[k] ?? ''])) })
    let line = ''
    let receive: ((value: Record<string,unknown>) => void) | undefined
    let ended = false
    // Cancellation, over-sized replies and normal teardown share one process-tree shutdown.
    let closing: Promise<void> | undefined
    const close = () => {
      signal.removeEventListener('abort', abort)
      receive?.({ failure: '窗口测试已停止' })
      return closing ??= ended ? Promise.resolve() : child.killTree().then(async () => { await child.exited })
    }
    const abort = () => { void close().catch(() => {}) }
    signal.addEventListener('abort', abort, { once: true })
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      line += chunk
      if (line.length > 12_000_000) { receive?.({ failure: '截图过大' }); abort(); return }
      if (!line.includes('\n')) return
      try { receive?.(JSON.parse(line)) } catch { receive?.({ failure: '窗口驱动回传异常' }) }
      line = ''
    })
    void child.exited.then(() => { ended = true; receive?.({ failure: '窗口进程结束' }) })
    const exchange = async (data: unknown) => {
      signal.throwIfAborted()
      if (ended || closing) throw Error('窗口进程已结束')
      const result = await new Promise<Record<string,unknown>>((ok, fail) => {
        receive = ok
        if (!child.writeStdin || child.pid < 1) fail(Error('Windows 驱动不可用'))
        else child.writeStdin(Buffer.from(JSON.stringify(data)).toString('base64') + '\n')
      })
      receive = undefined
      signal.throwIfAborted()
      if (result.failure) throw Error('Windows 界面测试失败 · ' + String(result.failure))
      return result
    }
    try {
      if (!(await exchange({ target: plan.target })).ready) throw Error('未找到可用测试窗口')
      return {
        close,
        async step(step): Promise<Snapshot> {
          const { items, match, png } = await exchange(step)
          if (!Array.isArray(items) || items.some(v => typeof v !== 'string')) throw Error('控件快照无效')
          return { items, match: match === true, ...(typeof png === 'string' ? { image: save(Buffer.from(png, 'base64')) } : {}) }
        },
      }
    } catch (err) { await close(); throw err }
  }
}

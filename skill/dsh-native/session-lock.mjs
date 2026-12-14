// DSH 0.3 turns both in-process and cross-process write contention into
// SessionAlreadyOwnedError. Headless forwards its message, the SDK prefixes
// session/resume, and the Web controller maps it to session/writer-held.
// An unrelated EBUSY, access denial or storage failure must not trigger a retry.
export function isSessionLocked(message, target) {
  if (typeof message !== 'string') return false;
  const owner = /\bsession "([\w-]+)" is already owned by an active write handle\b/i.exec(message);
  if (owner) return !target || owner[1] === target;
  return /(?:^|[\s"(\[:])(?:SessionAlreadyOwnedError|session\/writer-held)(?=$|[\s":)\],])/i.test(message)
    // Older dispatchers can pass just the reason, without an ID.
    || /^(?:(?:dsh|session\/resume):\s*)?already owned by an active write handle\.?$/i.test(message.trim());
}

// Missing configuration or a plugin for a session is not a missing session.
export function isSessionMissing(message, target) {
  if (!target || typeof message !== 'string') return false;
  const match = /\bsession ["']?([\w-]+)["']? (?:does not exist|not found)(?=$|[;.!])/i.exec(message.trim())
    ?? /\b(?:unknown session|no (?:stored|persisted) session):? ["']?([\w-]+)["']?[.!]?$/i.exec(message.trim());
  return match?.[1] === target;
}

export function lockHint(lang, platform = process.platform) {
  if (lang === 'en') {
    const quit = platform === 'win32' ? 'quit DeepSeek Harness Desktop completely from the system tray'
      : platform === 'darwin' ? 'quit DeepSeek Harness Desktop with ⌘Q'
      : 'quit DeepSeek Harness Desktop completely';
    return 'Another process holds the session write lock. If Desktop owns it, ' + quit
      + '. Otherwise wait for the other writer (dsh web or another task) to release it. Retry with the original session ID.';
  }
  const quit = platform === 'win32' ? '从系统托盘完全退出 DeepSeek Harness Desktop'
    : platform === 'darwin' ? '按 ⌘Q 完全退出 DeepSeek Harness Desktop'
    : '完全退出 DeepSeek Harness Desktop';
  return '会话写入锁被占用。如果是桌面端占用，请' + quit
    + '。如果是 dsh web 或其他任务正在写入，请等它结束。锁释放后，请按原会话 ID 重试。';
}

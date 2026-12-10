/**
 * workbench-worktree —— 同仓并发写任务的冲突感知可选 Git Worktree 隔离器。
 *
 * 设计原则：
 *  1. 跨仓并发 / 只读任务（write_intent='readonly'）零成本直接走主目录，绝不强建 worktree；
 *  2. 仅在同一 Git 仓库存在其他活跃写工单时，才在受控数据目录（绝不在业务仓内部）创建独立 worktree；
 *  3. 关闭回收时严格执行安全检查：只要存在未提交变更或未合入提交，默认绝不强删（返回 kept_dirty）。
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 20_000

async function runGit(cwd, args, { timeout = GIT_TIMEOUT_MS } = {}) {
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    timeout,
    maxBuffer: 4 * 1024 * 1024,
  })
  return { stdout: String(stdout ?? '').trim(), stderr: String(stderr ?? '').trim() }
}

export function slugifyRepoName(repoRoot) {
  const raw = basename(resolve(String(repoRoot || 'repo')))
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 32) || 'repo'
  const hash = createHash('sha256').update(resolve(String(repoRoot || ''))).digest('hex').slice(0, 6)
  return `${raw}-${hash}`
}

export function shortTicketSlug(ticketId) {
  const clean = String(ticketId ?? 'tk')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '')
    .slice(0, 20)
  return clean || 'tk'
}

export function resolveWorktreeDir({ baseDir, repoRoot, ticketId }) {
  const root = resolve(String(baseDir))
  return join(root, slugifyRepoName(repoRoot), shortTicketSlug(ticketId))
}

export function createWorktreeManager({ baseDir, logger = console } = {}) {
  async function probeGitRepo(dir) {
    const target = resolve(String(dir || ''))
    if (!target || !existsSync(target)) {
      return { isGit: false, hasHead: false, topLevel: null, headSha: null, branch: null }
    }
    try {
      const top = await runGit(target, ['rev-parse', '--show-toplevel'])
      const topLevel = top.stdout ? resolve(top.stdout) : target
      let headSha = null
      let branch = null
      try {
        const rev = await runGit(topLevel, ['rev-parse', '--verify', 'HEAD'])
        headSha = rev.stdout || null
        const br = await runGit(topLevel, ['rev-parse', '--abbrev-ref', 'HEAD'])
        branch = br.stdout || null
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 探测 Git HEAD 跳过（可能为空仓库）: ${err?.message ?? err}`)
      }
      return { isGit: true, hasHead: Boolean(headSha), topLevel, headSha, branch }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 目录非 Git 仓库，将使用共享工作区: ${err?.message ?? err}`)
      return { isGit: false, hasHead: false, topLevel: null, headSha: null, branch: null }
    }
  }

  async function prepareWorktree({ repoRoot, ticketId, branchName = null, worktreeBaseDir = baseDir }) {
    const probe = await probeGitRepo(repoRoot)
    if (!probe.isGit) {
      return { ok: false, fallbackShared: true, reason: 'not_git_repo', effectiveCwd: resolve(repoRoot) }
    }
    if (!probe.hasHead) {
      return { ok: false, fallbackShared: true, reason: 'no_head_commit', effectiveCwd: probe.topLevel }
    }
    if (!worktreeBaseDir) {
      return { ok: false, fallbackShared: true, reason: 'no_worktree_base_dir', effectiveCwd: probe.topLevel }
    }

    const worktreePath = resolveWorktreeDir({ baseDir: worktreeBaseDir, repoRoot: probe.topLevel, ticketId })
    const branch = branchName || `dsh/${shortTicketSlug(ticketId)}`

    // 幂等复用：崩溃重试时若目标 worktree 已存在且有效则直接复用
    if (existsSync(worktreePath)) {
      try {
        const existingTop = await runGit(worktreePath, ['rev-parse', '--show-toplevel'])
        if (existingTop.stdout) {
          const curBranch = await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).catch((err) => {
            logger?.debug?.(`dsh-assistant: 读取既有 worktree 分支名跳过: ${err?.message ?? err}`)
            return { stdout: branch }
          })
          logger?.info?.(`dsh-assistant: 复用既有工单 worktree ${worktreePath} (${curBranch.stdout || branch})`)
          return {
            ok: true,
            reused: true,
            repoRoot: probe.topLevel,
            worktreePath: resolve(existingTop.stdout),
            branch: curBranch.stdout || branch,
            baseSha: probe.headSha,
          }
        }
      } catch (err) {
        logger?.warn?.(`dsh-assistant: 既有 worktree 目录探测异常，将尝试重新挂载: ${err?.message ?? err}`)
      }
    }

    await mkdir(join(worktreePath, '..'), { recursive: true })
    try {
      // 若分支已由早先中断步骤建好，则直接挂载该分支；否则基于当前 HEAD 新建分支
      let branchExists = false
      try {
        await runGit(probe.topLevel, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
        branchExists = true
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 分支 ${branch} 尚未存在，准备新建: ${err?.message ?? err}`)
      }

      if (branchExists) {
        await runGit(probe.topLevel, ['worktree', 'add', worktreePath, branch])
      } else {
        await runGit(probe.topLevel, ['worktree', 'add', '-b', branch, worktreePath, 'HEAD'])
      }
      logger?.info?.(`dsh-assistant: 已为同仓并发写工单创建隔离 worktree ${worktreePath} (${branch})`)
      return {
        ok: true,
        reused: false,
        repoRoot: probe.topLevel,
        worktreePath,
        branch,
        baseSha: probe.headSha,
      }
    } catch (err) {
      logger?.warn?.(`dsh-assistant: 创建 worktree 失败（${probe.topLevel}）: ${err?.message ?? err}`)
      return {
        ok: false,
        fallbackShared: false,
        reason: 'worktree_create_failed',
        error: err?.message ?? String(err),
      }
    }
  }

  async function inspectWorktreeSafety({ repoRoot, worktreePath, baseSha = null }) {
    if (!worktreePath || !existsSync(worktreePath)) {
      return { exists: false, clean: true, dirtyFiles: 0, unmergedCommits: 0 }
    }
    const statusRes = await runGit(worktreePath, ['status', '--porcelain'])
    const dirtyLines = statusRes.stdout ? statusRes.stdout.split('\n').filter((line) => line.trim().length > 0) : []
    const dirtyFiles = dirtyLines.length

    let unmergedCommits = 0
    try {
      const compareRef = baseSha || (await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'])).stdout
      if (compareRef) {
        const revRes = await runGit(worktreePath, ['rev-list', '--count', `${compareRef}..HEAD`])
        unmergedCommits = Number.parseInt(revRes.stdout, 10) || 0
      }
    } catch (err) {
      logger?.debug?.(`dsh-assistant: 检查 worktree 未合并提交数降级按保守保留处理: ${err?.message ?? err}`)
      unmergedCommits = 1
    }

    return {
      exists: true,
      clean: dirtyFiles === 0 && unmergedCommits === 0,
      dirtyFiles,
      unmergedCommits,
    }
  }

  async function cleanupWorktree({ repoRoot, worktreePath, branch = null, baseSha = null, force = false }) {
    if (!worktreePath) return { status: 'none', removed: false }
    const safety = await inspectWorktreeSafety({ repoRoot, worktreePath, baseSha })
    if (!safety.exists) {
      try {
        if (repoRoot && existsSync(repoRoot)) await runGit(repoRoot, ['worktree', 'prune'])
      } catch (err) {
        logger?.debug?.(`dsh-assistant: worktree prune 跳过: ${err?.message ?? err}`)
      }
      return { status: 'cleaned', removed: false, reason: 'already_absent', ...safety }
    }

    if (!safety.clean && !force) {
      logger?.info?.(`dsh-assistant: 保留含未提交/未合入变更的 worktree ${worktreePath} (dirty=${safety.dirtyFiles}, commits=${safety.unmergedCommits})`)
      return { status: 'kept_dirty', removed: false, worktreePath, branch, ...safety }
    }

    const args = force ? ['worktree', 'remove', '--force', worktreePath] : ['worktree', 'remove', worktreePath]
    await runGit(repoRoot, args)
    if (branch) {
      try {
        await runGit(repoRoot, ['branch', force ? '-D' : '-d', branch])
      } catch (err) {
        logger?.debug?.(`dsh-assistant: 清理 worktree 分支 ${branch} 跳过: ${err?.message ?? err}`)
      }
    }
    logger?.info?.(`dsh-assistant: 已安全回收干净 worktree ${worktreePath}`)
    return { status: 'cleaned', removed: true, worktreePath, branch, ...safety }
  }

  return {
    probeGitRepo,
    prepareWorktree,
    inspectWorktreeSafety,
    cleanupWorktree,
  }
}

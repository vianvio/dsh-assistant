import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

import { createMemoryStore } from '../src/workbench-memory-store.js'
import { createWorkbenchCore } from '../src/workbench-core.js'

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} }

test('Phase 3: Cytoscape 自包含 vendor bundle 已生成且保持零 runtime npm 依赖', () => {
  const vendorPath = resolve(process.cwd(), 'src/vendor/workbench-graph-libs.mjs')
  assert.equal(existsSync(vendorPath), true, 'src/vendor/workbench-graph-libs.mjs 必须存在')
  assert.ok(statSync(vendorPath).size > 100_000, 'vendor bundle 应包含完整的 Cytoscape + dagre + fcose')
})

test('Phase 3: core.memoryGraph() 返回复合项目框、多对多边、用户设定连线与疑似重复实体对照', () => {
  const store = createMemoryStore({ filePath: ':memory:', logger: silentLogger })
  const core = createWorkbenchCore({ store, logger: silentLogger, now: () => Date.parse('2026-04-12T10:00:00Z') })
  try {
    store.appendEpisodicEvents({
      source: { id: 'recording:m1', kind: 'recording', title: '周会录音', version: 1 },
      events: [{
        eventId: 'ev:r1',
        sourceSeq: 1,
        eventType: 'transcript_segment',
        role: 'speaker',
        authority: 'meeting_participant',
        occurredAt: '2026-04-11T09:00:00Z',
        content: '支付网关升级由张伟负责，同时老张在同步跟进支付网关升级上线方案，依赖风控规则更新。',
      }],
    })
    const applied = store.applyPlan({
      actorAuthority: 'meeting_participant',
      plan: {
        domains: [{
          domainId: 'dom:pay',
          name: '支付系统',
          definition: '核心交易链路',
          evidence: [{ eventId: 'ev:r1', quote: '支付网关升级' }],
        }],
        matters: [
          {
            matterId: 'mat:gw1',
            domainId: 'dom:pay',
            title: '支付网关升级',
            summary: '核心网关版本切换',
            identityAttrs: { domain: 'pay', object: '支付网关升级', intent: '版本切换' },
            evidence: [{ eventId: 'ev:r1', quote: '支付网关升级由张伟负责' }],
          },
          {
            matterId: 'mat:gw2',
            domainId: 'dom:pay',
            title: '支付网关升级上线方案',
            summary: '网关灰度上线步骤',
            identityAttrs: { domain: 'pay', object: '支付网关升级上线方案', intent: '灰度上线' },
            evidence: [{ eventId: 'ev:r1', quote: '支付网关升级上线方案' }],
          },
          {
            matterId: 'mat:risk',
            domainId: 'dom:pay',
            title: '风控规则更新',
            summary: '配套风控策略',
            identityAttrs: { domain: 'pay', object: '风控规则更新', intent: '配套更新' },
            evidence: [{ eventId: 'ev:r1', quote: '依赖风控规则更新' }],
          },
        ],
        people: [
          {
            personId: 'per:zw',
            label: '张伟',
            aliases: ['老张'],
            evidence: [{ eventId: 'ev:r1', quote: '张伟负责' }],
          },
          {
            personId: 'per:lz',
            label: '老张',
            evidence: [{ eventId: 'ev:r1', quote: '老张在同步跟进' }],
          },
        ],
        relations: [
          {
            fromKind: 'person', fromId: 'per:zw',
            toKind: 'matter', toId: 'mat:gw1',
            relationKind: 'responsible_for',
            evidence: [{ eventId: 'ev:r1', quote: '支付网关升级由张伟负责' }],
          },
          {
            fromKind: 'matter', fromId: 'mat:gw1',
            toKind: 'matter', toId: 'mat:risk',
            relationKind: 'depends_on',
            condition: { scope: { matterIds: ['mat:gw1'] } },
            conditionText: '上线前依赖风控规则更新',
            evidence: [{ eventId: 'ev:r1', quote: '依赖风控规则更新' }],
          },
        ],
      },
    })
    assert.equal(applied.ok, true, JSON.stringify(applied.violations ?? []))

    // 写入一条项目级用户设定，应作为 directive 节点 + applies_to 边出现在图谱中
    core.createMaterial({
      operationId: 'op:dir-pay',
      kind: 'directive',
      title: '支付发版窗口',
      body: '仅允许周二周四上午发版',
      scope: 'dom:pay',
    })

    const g = core.memoryGraph()
    assert.equal(g.stats.domains, 1)
    assert.equal(g.stats.matters, 3)
    assert.equal(g.stats.people, 2)
    assert.equal(g.stats.directives, 1)

    // 复合父子关系：matter.parent === 'dom:pay'
    const gw1 = g.nodes.find((n) => n.id === 'mat:gw1')
    assert.equal(gw1?.parent, 'dom:pay')

    // 显式边 + 隐式人物共现边 + directive applies_to 边
    assert.ok(g.edges.some((e) => e.source === 'mat:gw1' && e.target === 'mat:risk' && e.kind === 'depends_on' && e.explicit === true))
    assert.ok(g.edges.some((e) => e.source === 'per:zw' && e.target === 'mat:gw1' && e.kind === 'responsible_for'))
    assert.ok(g.edges.some((e) => e.source === 'per:lz' && e.target === 'mat:gw2' && e.kind === 'participates' && e.explicit === false))
    assert.ok(g.edges.some((e) => e.kind === 'applies_to' && e.target === 'dom:pay'))

    // 疑似重复实体检测：应检出 人物(张伟 vs 老张) 和 事情(支付网关升级 vs 支付网关升级上线方案)
    const personDup = g.duplicateCandidates.find((c) => c.entityKind === 'person')
    assert.ok(personDup, '应检出疑似重复人物（张伟 vs 老张）')
    const matterDup = g.duplicateCandidates.find((c) => c.entityKind === 'matter')
    assert.ok(matterDup, '应检出同项目下疑似重复事情')

    // 标记人物不同人（not_same_as）后，应不再出现在疑似重复候选中
    core.calibrateIdentity('per:zw', {
      otherId: 'per:lz',
      decision: 'different',
      expectedVersion: 1,
      expectedOtherVersion: 1,
      operationId: 'op:diff-p',
    })
    const g2 = core.memoryGraph()
    assert.equal(g2.duplicateCandidates.filter((c) => c.entityKind === 'person').length, 0, '标记 not_same_as 后不应再提示重复')

    // 手动增删显式关系（经 WorkbenchUserInputAdapter -> applyPlan）
    core.upsertRelation({
      operationId: 'op:add-rel',
      fromKind: 'matter', fromId: 'mat:gw2',
      toKind: 'matter', toId: 'mat:risk',
      relationKind: 'blocks',
    })
    const g3 = core.memoryGraph()
    const blocksEdge = g3.edges.find((e) => e.source === 'mat:gw2' && e.target === 'mat:risk' && e.kind === 'blocks')
    assert.ok(blocksEdge, '应新增 blocks 关系边')

    core.removeRelation(blocksEdge.id, { operationId: 'op:rm-rel' })
    const g4 = core.memoryGraph()
    assert.equal(g4.edges.some((e) => e.id === blocksEdge.id), false, '移除后 blocks 关系边应消失')
  } finally {
    store.close()
  }
})

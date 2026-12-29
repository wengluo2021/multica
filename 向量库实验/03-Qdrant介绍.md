# 03｜Qdrant：给向量贴标签、按工作区过滤、做混合检索

> **未实测，仅原理与工程对照。Qdrant 未参加本次实测。** 本项目的引擎实验只跑了 PostgreSQL + pgvector 和 Milvus。本文的代码是沙盒示例；没有 Qdrant 的延迟、召回或资源成绩。

## 1. 定位与目标：多工作区 RAG 为什么会关注它？

Qdrant 是开源向量搜索服务。把每段手册想成一张卡片：**向量决定卡片和问题有多像，标签决定卡片能不能参加这次搜索。** 比如两个工作区都有关于 Redis `NOAUTH` 的手册，即使内容相似，也不能让工作区 A 的用户看到工作区 B 的那份。

后端先确认访问范围，再对问题编码；Qdrant 在指定范围内找候选；应用按 ID 回原文库核对版本和权限，再把证据交给生成模型。数据库提供过滤与排序，不负责确认登录身份、给出排障根因，也不会自动同步业务库的权限变更。

| 实际需求 | Qdrant 提供什么 | 应用还要做什么 |
| --- | --- | --- |
| 多工作区共享检索服务 | 向量与归属字段可放在同一条记录上，查询支持过滤 | 构造服务端授权范围，设计撤权及回源校验 |
| 同时搜口语描述和错误码 | 支持稠密、稀疏向量及融合查询 | 选择模型、固定词表、核对原文与操作条件 |
| 检索负载与工单读写隔离 | 独立服务可单独运维、分片与扩容 | 维护数据同步、监控、故障降级和恢复 |

本文延续 SQL 式的小例子：`filter` 像 `WHERE`，`with_payload` 像挑选返回字段，`limit` 像 `LIMIT`。示例集合 `runbooks_lab` 和点数据见[附录](#9-附录术语表和配置示例)。

## 2. 核心概念：一段手册怎么变成一个 Point？

| 名词 | 大白话 | 排障知识库例子 |
| --- | --- | --- |
| Collection（集合） | 装同类卡片的柜子 | `runbooks_lab`，统一约定向量名称、维度和度量 |
| Point（点） | 一张有编号的卡片 | Redis 手册中“核对认证方式”这一步；点 ID 用无符号整数或 UUID，自定义字符串另放 `chunk_id` |
| Vector（向量） | 供相似度比较的数字表示 | 让“拿不到连接凭据”和“认证配置错误”有机会互相找到 |
| Payload（元数据） | 卡片上的归属、出处和备注 | 工作区、版本、标签、是否发布、允许读者 |
| Payload Index（字段索引） | 按常用标签建立目录 | 快速缩小工作区范围，也帮助查询计划估算过滤后有多少候选 |
| Named Vectors（命名向量） | 同一张卡片可以有多种数字表示 | `text_dense` 表达语义、`text_sparse` 表达词项；请求用 `using` 选一路 |
| Sparse Vectors（稀疏向量） | 只保存非零位置和权重 | `indices` 是词项编号，`values` 是相应权重 |

下面是用于后续例子的一个 Point。**4 维稠密坐标和两个稀疏词项只是教学数据**，不代表真实语义或测试配置。

```json
{
  "id": "81c119e7-8197-465f-9140-bfbab9b02001",
  "vector": {
    "text_dense": [0.9, 0.1, 0.0, 0.0],
    "text_sparse": {"indices": [7, 42], "values": [0.4, 1.2]}
  },
  "payload": {
    "workspace_id": "demo-workspace",
    "doc_id": "redis-authentication",
    "chunk_id": "redis-authentication:step-02",
    "source": "runbooks/redis-authentication.md",
    "tags": ["redis", "authentication"],
    "acl": ["group:oncall", "group:platform"],
    "timestamp": "2026-01-15T08:00:00Z",
    "version": 3,
    "published": true
  }
}
```

**同一个坐标要代表同一件事。** 文档与查询应采用兼容的稠密模型和处理方式；同维度不能证明模型兼容。稀疏的 `42` 在写入与查询时必须代表同一个词项。换模型、词表或切块方法要记录版本并验证重建，不能直接把不兼容的数据混进原字段。

## 3. 向量怎么贴标签：Payload 设计、索引与修改

| 字段 | 表示与含义 | 哪些场合值得建索引 |
| --- | --- | --- |
| `workspace_id` | 工作区的稳定字符串 ID | 每次搜索都过滤时优先用 `keyword`；支持版本可评估 `is_tenant` |
| `doc_id` | 原文档 ID，不使用会改名的标题 | 常按文档筛选或同步整篇删除时用 `keyword` |
| `source` | 回源引用的文件或文档位置 | 多数只返回不筛选，无需为了展示建索引；不要存敏感路径或临时签名 |
| `chunk_id` | 业务片段编号，可与 Point ID 分开 | 常按业务片段查找时考虑 `keyword`；能直接用 Point ID 时勿重复投入 |
| `tags` | 字符串数组，例如 `redis`、`authentication` | 真有按标签筛选需求才建 `keyword`，标签不等于授权 |
| `acl` | 允许读取的主体数组，例如 `group:oncall` | 查询必须限定读者时考虑 `keyword`；权威 ACL 仍由业务服务维护 |
| `timestamp` | 源片段更新时间，用 RFC 3339 表示 | 经常做时间范围过滤时考虑 `datetime`，别和入库时间混用 |
| `published`、`version` | 布尔发布状态、整数源版本 | 状态常参与过滤可评估布尔索引；版本若只对账，不必建索引 |

**先给最常查、能显著缩小范围的字段建索引。** 给几乎所有记录都为 `true` 的字段建索引，不一定有给区分度高的工作区字段建索引那样的收益。索引也会增加写入、内存和重建成本。

```http
PUT /collections/runbooks_lab/index?wait=true
Content-Type: application/json

{"field_name":"workspace_id","field_schema":{"type":"keyword","is_tenant":true}}
```

`is_tenant` 是目标版本支持时的租户索引优化提示，不会自动加上工作区条件，也不提供授权。版本不支持就先使用普通 `"field_schema":"keyword"`。计划利用过滤感知的 HNSW 时，优先在导入前创建常用字段索引；对已有集合补索引后，核对是否需要重建图，不能假定原图立即得到同样的优化。

### 设置字段和删除字段不是删除记录

以下是后台同步服务的请求示意，假定已经核对 Point ID、版本和归属，不把任意 ID 或删除条件暴露给前端。

```http
POST /collections/runbooks_lab/points/payload?wait=true
Content-Type: application/json

{"points":["81c119e7-8197-465f-9140-bfbab9b02001"],"payload":{"tags":["redis","auth-reviewed"]}}
```

这个请求替换 `tags` 字段的整个数组，不影响其他 payload 字段。`PUT /collections/runbooks_lab/points/payload` 则是覆盖全部 payload，需要带上完整的归属和权限字段。

```http
POST /collections/runbooks_lab/points/payload/delete?wait=true
Content-Type: application/json

{"points":["81c119e7-8197-465f-9140-bfbab9b02001"],"keys":["tags"]}
```

去掉 `tags` 不会删除 Point 或向量。真正下线手册时，要同步更新发布状态或删除 Point，并验证源库已下线的内容不会被引用；ACL 或工作区字段缺失时，应该拒绝返回证据。

## 4. 按工作区过滤：像写 `WHERE` 一样明确

### 4.1 JSON Filter 和查询请求

假设服务端确认用户属于 `demo-workspace`，授权主体包含 `group:oncall` 或 `user:42`。要查询的是：**工作区相同、已发布，而且至少有一个主体在片段的 ACL 中。** PostgreSQL 中，`acl` 若为文本数组，意思类似：

```sql
SELECT chunk_id, source FROM runbook_chunks
WHERE workspace_id = 'demo-workspace'
  AND published IS TRUE
  AND acl && ARRAY['group:oncall', 'user:42']::text[];
```

Qdrant 按以下 `filter` 限定候选：

```json
{
  "must": [
    {"key": "workspace_id", "match": {"value": "demo-workspace"}},
    {"key": "published", "match": {"value": true}},
    {"key": "acl", "match": {"any": ["group:oncall", "user:42"]}}
  ]
}
```

`must` 是所有条件都满足；`should` 是组内至少匹配一个；`must_not` 排除匹配项。简单主体数组可用 `match.any` 判断是否有交集。若改成对象数组、要求两个条件必须匹配到同一个 ACL 对象，需使用合适的 `nested` 条件，不能沿两个独立字段路径随意组合。准确匹配也不会把字符串 `"true"` 转成布尔值 `true`。

下面是只跑语义的一次查询。为分开验证范围和 ANN 的误差，此处用 `exact: true` 做精确参照：

```http
POST /collections/runbooks_lab/points/query
Content-Type: application/json

{
  "using":"text_dense", "query":[1,0,0,0], "limit":5,
  "filter":{"must":[
    {"key":"workspace_id","match":{"value":"demo-workspace"}},
    {"key":"published","match":{"value":true}},
    {"key":"acl","match":{"any":["group:oncall","user:42"]}}
  ]},
  "params":{"exact":true}, "with_payload":["chunk_id","version","source"]
}
```

真实应用由服务端从会话及权限库得到工作区和主体集合。没有访问权就不发搜索请求，不允许前端传入可以覆盖强制过滤的表达式。**不能把工作区放到 `should` 当可选项，也不能全库取前五后再删掉其他工作区的结果**：越权候选可能抢占名额，排序和返回数也会因此变形。回源时仍核对权限和版本，避免向量副本保留已撤销的 ACL。

### 4.2 过滤为什么影响 HNSW 的召回和耗时？

HNSW 像在相似卡片之间铺路。如果大量沿途卡片都不满足条件，剩下的路线可能不好走。Qdrant 可利用 payload 索引估计合规候选数量，在合适的时候选扫描或过滤感知的向量搜索；建立相关字段索引后，某些过滤条件可利用额外的图连接。具体搜索计划取决于版本、索引、分段状态和候选范围，不能保证所有组合过滤都得到同样优化。

| 过滤和数据形态 | 风险 | 怎么验证 |
| --- | --- | --- |
| 某工作区只有很少的合法片段 | 前五不一定有足够记录，本来就可能少于五条 | 先按同一过滤统计候选，再查精确向量；不要扩大权限来补齐 |
| 工作区较大，再叠加 ACL、状态和时间 | 复杂组合可能只有少量图路径可用；近似搜索可能漏掉有资格的邻居 | 同一个过滤分别跑精确和 ANN，比较 Top-K 重合与尾延迟；只调一项参数，保留初始结果 |
| 过滤字段类型混用或缺少索引 | 类型不符会少结果；范围估计或筛选也可能变慢 | 核对实际 payload 和索引类型，用不同大小的工作区和筛选组合复测 |
| 大量工作区的冷热和体量差别明显 | 热工作区可能占用更多资源，过多集合或分片也会增加维护成本 | 从共享集合加必选过滤起步；有明确路由和容量需求再评估自定义分片或拆集合 |

工作区 payload 索引和自定义 shard key 各做一件事：前者优化过滤，后者影响数据放置与请求路由；两者都不能替代应用授权。实际过滤参数与规模范围：【待补：按真实工作区分布冻结用例后测量】。

## 5. 混合检索：一边懂意思，一边抓错误码

例如问“凭据已经轮换，为什么客户端仍然报 `NOAUTH`？”稠密通道可以找出说法不同的“认证配置没有更新”；稀疏通道可以把精确错误码及服务名留在候选中。稀疏向量不是字符串搜索本身：它是否能保留 `NOAUTH`，取决于分词、大小写规范化、词表及编码方式。

| 路径 | 擅长 | 容易漏什么 |
| --- | --- | --- |
| Dense | 同义改写、口语描述、概念相近的片段 | 很短的错误码、命令片段和专有标记可能表达得不够强 |
| Sparse | 固定标记和具有区分度的词项；使用共享词项空间和权重 | 查询措辞与手册完全不同，或分词没有保留标记时可能找不到 |
| RRF | 按两路榜单上的名次加分，避开分数单位不同的问题 | 两路都漏掉的片段无法被找回；两路都把无关片段排高时，融合也可能排高 |
| DBSF | 在各路候选里按各自的分数分布做归一化，再融合 | 候选少或分数有异常值时结果可能不稳；要用标注题验证，而不是默认它更好 |

**Query API 的 `prefetch` 是先各找一小批。** 两个 prefetch 分别用 `text_dense` 和 `text_sparse`，各自限定相同的工作区和 ACL；顶层 `query` 再用 `fusion: "rrf"` 合榜，顶层也保留过滤。候选范围一定要在两路就约束住，不能只依赖输出阶段再筛。`rrf` 按名次合并，不直接把余弦原分与稀疏内积相加；两路都靠前常会加分。前置候选太少时融合看不到被截掉的证据。若要分页，前置 `limit` 至少要能覆盖主查询的 `limit + offset`，否则后页可能很短或为空。

```ts
// POST /collections/runbooks_lab/points/query
// workspaceId、principalIds 由后端鉴权后提供，不接受客户端覆盖。
// dense 和 sparse 是应用生成的向量；先判定用户确实有权查询该工作区。
type Sparse = { indices: number[]; values: number[] };
function buildHybridQuery(dense: number[], sparse: Sparse,
  workspaceId: string, principalIds: string[]) {
  if (!workspaceId || principalIds.length === 0) throw new Error("Missing authorized scope");
  const filter = { must: [
    { key: "workspace_id", match: { value: workspaceId } },
    { key: "published", match: { value: true } },
    { key: "acl", match: { any: principalIds } },
  ] };
  return {
    prefetch: [
      { using: "text_dense", query: dense, limit: 10, filter },
      { using: "text_sparse", query: sparse, limit: 10, filter },
    ],
    query: { fusion: "rrf" },
    filter,
    limit: 5,
    with_payload: ["chunk_id", "doc_id", "source", "version"],
  };
}
```

`10` 和 `5` 只是让示例容易读，不是调优结论。上述形状使用 Query API 的融合操作；部署前按目标版本核对 `prefetch`、`fusion` 及参数支持。**Qdrant 内置 RRF 的细节与参数不应假定等于现有应用的 RRF 实现**。如果要比较服务后端谁更合适，先让双方使用同一候选策略和应用侧融合函数，再把 Qdrant 内置融合另列一组。

**怎样核对混合有没有帮助？** 给同一问题分别保存 dense-only、sparse-only 和 hybrid 三个榜单，标注正确片段是在哪一路被漏掉或被融合挤出。按错误码、同义改写、两主题和无证据题分别核对。`NOAUTH` 查不对，先检查编码端是否保留了这个词项，再调融合；两路都没找回的证据，调 RRF 没用。

## 6. 一次查询与存储架构：分片不等于分段，mmap 不等于没内存

```mermaid
flowchart LR
    U[用户问题] --> A[应用鉴权和两路编码]
    A --> Q[Qdrant 接收 Query API 请求]
    Q --> S1[分片 A 的可用副本]
    Q --> S2[分片 B 的可用副本]
    S1 --> T1[本地分段 向量索引和标签索引]
    S2 --> T2[本地分段 向量索引和标签索引]
    T1 --> M[归并候选并完成顶层融合]
    T2 --> M
    M --> R[回源核对权限与版本]
    R --> O[输出带来源的证据或答案]
    C[Raft 协调集群拓扑和集合结构] -. 决定分片布局 .-> Q
```

这是分布式部署的职责示意；单机不需要经过多节点网络。哪个副本处理请求、路由范围和等待行为取决于部署与请求。做多分片混合时应验证顶层融合的全局行为；不能把嵌套 prefetch 内的分片局部融合当成同一种全局榜单。

| 概念 | 大白话 | 排障手册例子 |
| --- | --- | --- |
| Collection | 整个逻辑柜子 | 一个集合保存发布手册的点；索引、向量字段和副本配置以集合为单位管理 |
| Shard（分片）与 Replica（副本） | 把数据拆给几台机器；再给某一份多存几个拷贝 | 分片是不同记录的范围，副本是同一分片的拷贝。启用集群不等于自动具备期望的复制与故障切换保证 |
| Segment（分段） | 分片内的一叠记录及其查找结构，后台优化器会调整 | 新写入时，小分段可能扫描；后台建索引、合并和写入同时发生，可能影响查询尾部延迟 |
| 内存与 mmap | 热数据或索引可驻内存；mmap 将文件映射到进程地址空间，由系统按需加载页面 | 映射到磁盘不代表不占 RAM，操作系统页缓存仍会占用内存；冷查更可能触发 I/O。向量和索引的存储策略要分开核对 |
| WAL（预写日志） | 记录本地变更供应用与恢复 | 写入确认、已可查询和后台索引完成是不同状态；验证写后可见和失败重试 |
| Raft | 帮多个节点一致地管理拓扑与集合结构等元数据 | 共识不是把每条向量更新、工单事务及源库同步都放进一个跨库事务；点数据的可见性还取决于写入顺序、复制和读取设置 |

### 排障时先问：慢的是哪一段？

| 现象 | 第一步 | 下一步 |
| --- | --- | --- |
| 刚上传搜不到 | 用经过授权的过滤核对 Point 是否存在且版本正确 | 对账同步水位和写入结果；若能查到但没进榜，检查过滤、向量和值的类型 |
| 单路返回正确，融合后却漏 | 保存两路候选 ID 和各自名次 | 看候选上限、归并阶段和分片行为；不要先调整业务过滤来补证据 |
| 少数请求很慢或常抖动 | 将向量化、Qdrant、回源和生成分开计时 | 查冷读 I/O、payload/图索引是否使用、查询扇出、后台优化及数据倾斜 |
| 结果混入其他工作区或旧版手册 | 停止使用该批结果，核查两路查询条件和源库版本 | 增加越权与撤权用例；修同步与回源，不用提高分数阈值掩盖权限缺陷 |

```http
GET /collections/runbooks_lab
```

这是查看集合状态与配置的入口。可以核对向量名称和维度、配置中的索引类型、`payload_schema`、点数及优化状态。不要用某个配置存在就证明所有分段实际使用了该索引；需要结合目标版本的运行指标与查询试验。

## 7. 与 pgvector 的工程对照

**Qdrant 未参加本次实测，因此这里只做原理与工程能力对照，不给出延迟结论。** 两者都需要应用控制查询范围，差别在于向量放在哪里、检索怎么组织、更新时跨不跨服务。

| 维度 | PostgreSQL + pgvector | PostgreSQL + Qdrant |
| --- | --- | --- |
| 多工作区过滤 | 用 SQL `WHERE` 及业务字段，必要时联查权限；可以在同一个数据库视图里核对来源和版本 | 工作区和可见性投影成 payload，查询用 `filter`；可设字段索引或按需分片，需要对账与回源校验 |
| 混合检索 | pgvector 做向量查询，词面可走应用侧算法或 PostgreSQL 全文检索；需要自行设计候选合并。当前项目关键词与 RRF 跑在应用侧 | 同一 Point 存多种表示，Query API 可把 prefetch 和融合放在搜索服务里；仍要维护词表、模型和证据校验 |
| 运维组件 | 已有业务库可以复用；要监控向量查询是否挤占业务 CPU、连接、内存 | 多维护一个服务，独立扩缩容的同时要管理网络、备份、分片、副本、容量和告警 |
| 数据同步 | 片段原文和向量可同库存放；源文档更新可在 SQL 事务里让旧向量失效，但重算通常仍是异步的 | Qdrant 保存索引投影；新增、更新、撤权和删除都需传播。插入确认与应用能安全引用是两件事 |
| 事务与恢复 | 单库内可用 SQL 事务、一致快照与统一恢复流程 | Qdrant 的写入确认、顺序及副本可见性不提供与 PostgreSQL 的跨库原子提交；恢复要对齐水位，或从准本重建投影 |

[项目已完成的对照实验](01-pgvector与Milvus实验报告.md)只涉及 pgvector 与 Milvus：使用同一批向量，**900 对查询前五名顺序完全一致**；`Bounded` 静态语料轮平均只相差 **3.00 ms**，两轮 `Strong` 的差距则是数百毫秒。这些数字不能外推给 Qdrant。当前项目仍选 pgvector：现有结果没有排名收益，不值得为静态查询的几毫秒多维持一个服务和一套同步链路。

## 8. 如果未来要接 Qdrant，先补实验再切换

### 8.1 把“引擎快慢”和“找资料好坏”拆开做

| 要补的实验 | 具体方案 | 要保存的证据 |
| --- | --- | --- |
| 精确引擎对照 | 从现有 350 个正文向量与 100 道冻结题起步；两端复用同一文档和查询向量，同余弦度量、同授权范围、同 Top-K，先比较精确结果 | 数据及查询向量哈希、两端候选 ID、Top-K 顺序、分数差和失败记录 |
| 带过滤的近似检索 | 构造工作区小/大/冷热不同、ACL 和状态交叉、零合法候选、跨工作区相似乃至重复文本的组合，比较精确和 ANN | 合法候选数、索引召回、首条与前五业务证据、越权命中数；有越权即不能通过 |
| 混合检索效果 | 分别跑 dense-only、sparse-only、hybrid；保留现有关键词 + RRF 作为对照；错误码、同义改写、多来源和无证据题分组 | `Recall@K`、首条相关、证据覆盖、失败例及两路榜单；调参题和独立验收题分开 |
| 运行和更新 | 固定缓存状态与并发，单独量编码、数据库和回源；加上更新、删除、撤权、重试、积压及故障恢复 | P50/P95/P99、吞吐、失败率、内存/磁盘、写后可见时延、恢复时间 |

Qdrant 目标版本、硬件、并发、扩充题数、HNSW 参数、各路候选上限与验收阈值：【待补：评测前冻结配置】。Qdrant 的召回、P50/P95/P99、容量和恢复时间：【待补：未实测】。不要把现有 100 道题反复跑的次数报成新题数量，也不要把本节的规划描述成已部署。

### 8.2 数据同步与回滚路线

1. **定准本与身份。** 继续以 PostgreSQL 为文档、ACL 和版本准本，Qdrant 作为可重建的检索副本。用工作区、文档和片段身份确定稳定 Point ID；模型版本另用集合或明确标记管理，不能用单一裸 `chunk_id` 覆盖不同工作区。
2. **同库事务记录变更事件。** 在 PostgreSQL 更新原文或权限的同一事务落 outbox（待发事件表）。后台消费者重试把投影写到 Qdrant。不要在请求里先写两个系统，再假设两个成功或失败会同步发生。
3. **先全量，再跟进变更水位。** 从源库快照建影子集合，记录快照水位，重放后续保留的更新与删除。消费者按点串行或使用可校验的版本机制阻止旧事件覆盖新版本；`upsert` 同一 ID 本身不能阻止乱序。删除后保留所需的版本标记，避免晚到的旧事件复活已删除的点。
4. **影子查询，再小范围切读。** 新后端先只出对比日志，不给用户提供证据；对账后再小范围切换。验证动态授权和撤权后回源会拒绝旧 ACL，而不只是保证正常查到。
5. **回滚只切读，源数据不换。** 在回滚窗口内保留并维护原 pgvector 路径和索引。任一越权证据、持续同步积压、延迟或召回不达标时切回 pgvector；保留新的副本和日志排查。用新集合切换时可评估集合别名，但别名切换不能替代应用的跨后端开关和同步校验。

```text
拟议事件：{event_id, workspace_id, doc_id, chunk_id, version, operation}
对账顺序：源快照水位 → 已消费水位 → Point 版本与 ACL → 原文回查
回滚条件：越权证据立即切回；延迟、召回、积压按事先冻结的目标判断
```

同步水位保留时间、回滚窗口和恢复目标：【待补：团队定值并完成演练】。即使搜索 `wait=true` 返回成功，也只能说明该操作在 Qdrant 的等待语义下完成，不能证明源库最新事务、所有副本或待处理事件已自动一致。

## 9. 附录：术语表和配置示例

### 9.1 最小沙盒配置

下面的 REST 片段用于**阅读和搭建沙盒，未在本项目执行**。在隔离集合中先建结构，再建 `workspace_id`（§3）、`acl` 等实际要用的索引，最后插入 §2 的 Point。选用的服务器、客户端版本应支持 Query API 与命名稠密/稀疏向量；客户端鉴权按环境注入，不将 API 密钥放进示例。

```http
PUT /collections/runbooks_lab
Content-Type: application/json

{
  "vectors":{"text_dense":{"size":4,"distance":"Cosine"}},
  "sparse_vectors":{"text_sparse":{"index":{}}}
}
```

实际用 512 维模型时，将 `size` 与所有编码流程统一改成 512；稀疏向量不需要声明固定维度。下面给 ACL 建目录，和 `workspace_id` 使用各自的索引：

```http
PUT /collections/runbooks_lab/index?wait=true
Content-Type: application/json

{"field_name":"acl","field_schema":"keyword"}
```

把 §2 的完整 Point 放进 `points` 数组，发送到 `PUT /collections/runbooks_lab/points?wait=true`。再加入两个向量更相像的反例：一个属于其他工作区，另一个 ACL 不包含当前主体（或未发布）。按 §4 的精确请求和 §5 的混合请求核对：**只返回合规 Point，宁可不足五条**。若要排查过滤匹配数，可用 `POST /collections/runbooks_lab/points/count`，提供同一个 `filter` 和 `exact: true`，不要无条件扫描其他工作区。

### 9.2 术语速查

| 术语 | 一句话记住 |
| --- | --- |
| Payload / Payload Index | 辅助标签与查找标签的目录。是否授权取决于应用策略。 |
| Filter / Tenant | 本次允许进入候选集的条件 / 归属单位。归属字段本身不是权限。 |
| Named Vector | 给一种向量表示起名，以便写入和查询选择相同表示。 |
| Sparse Vector | 用索引和值保存非零词项；位置和权重由兼容的编码方式给出。 |
| HNSW / Exact | 走邻居图做近似搜索 / 在符合条件的数据范围内按精确方式比较。 |
| Prefetch / RRF | 每路先取候选 / 根据两路名次合榜。 |
| Shard / Segment / Replica | 分片 / 分片内部的数据批块 / 分片的一份拷贝。 |
| mmap / WAL / Raft | 文件内存映射 / 变更日志 / 集群元数据协调。 |
| Outbox / Shadow read | 在源库事务内记待发事件 / 对用户仍用旧路径，但并行获取新路径结果用于对比。 |

官方资料：[Payload](https://qdrant.tech/documentation/concepts/payload/)、[过滤条件](https://qdrant.tech/documentation/concepts/filtering/)、[字段与向量索引](https://qdrant.tech/documentation/concepts/indexing/)、[多租户](https://qdrant.tech/documentation/guides/multitenancy/)、[混合查询](https://qdrant.tech/documentation/concepts/hybrid-queries/)、[分布式部署](https://qdrant.tech/documentation/guides/distributed_deployment/)。同目录还有 [Milvus 介绍](02-Milvus介绍.md)。

## 结论

Qdrant 能把同一个片段的向量、工作区和其他标签放进一张卡片，支持在授权范围内分别找语义和词项候选，再把结果合榜。它适合列入多工作区向量搜索的候选，但是否值得引入，要用真实过滤、候选质量、同步成本和故障恢复来验证。**本项目没有 Qdrant 实测结果，继续用已有的 pgvector；将来先做精确对照，再评估复杂过滤、混合质量和迁移收益。**

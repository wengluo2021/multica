# 02｜Milvus 通用入门：从存入向量到找回相似内容

> 面向第一次接触向量数据库的开发者，也可作为接入和排障参考。本文用排障手册举例，方法同样适用于商品、文档、图片和客服知识库。架构以 Milvus 2.5 系列为主；部署形态与组件名称可能随版本变化。附录使用 Python 标准库调用 Milvus REST v2，不依赖本仓库或第三方 Python 包。

**短代码怎么读：** 正文中的 Python 小片段一次只展示一个动作。`call()` 是[附录的 REST 封装](#91-最小可运行示例建集合插入建索引加载查询)，会自动补上集合名。`query_vector` 指查询向量；想用附录的 4 维样本练习，可用 `[1, 0, 0, 0]`。这些片段不要求依次执行，完整程序仍放在附录。

## 1. 背景与目标：Milvus 帮忙查什么？

想象一本排障手册被拆成很多张卡片。每张卡片有编号、来源、正文，以及嵌入模型算出的一串数字。用户提问也会变成一串数字。**Milvus 的主要工作，是在指定范围内比较这些数字，找出最相近的几条。** 它能管向量、元数据、索引和查询，但不会因为安装了数据库，就自动把 Markdown 切好、证明根因或写出答案。

例如，用户说“旧版本退出时请求突然断了”，手册用的词却是“滚动发布连接排空”。关键词未必完全相同，向量搜索可以提供另一组候选。反过来，`NOAUTH`、`40P01` 这种精确标记可以再交给关键词通道，避免只靠语义相似度。两组候选合并后仍应核对原文。

| 问题 | 谁来做 | 排障手册例子 |
| --- | --- | --- |
| 一段文字如何变成向量？ | 应用选用的嵌入模型或显式接入的推理功能 | 把连接排空步骤编码成 512 个浮点数 |
| 在哪些记录里找？ | 应用先鉴权、构造范围；Milvus 执行过滤和检索 | 只搜当前工作区已发布的手册 |
| 结果是什么意思？ | 应用解释出处和分数，必要时用模型组织答案 | 分数高表示向量相近，不表示这就是根因 |
| 正文和版本以哪份为准？ | 应用选择权威来源 | 关系库保存正式手册，向量库可只保存 ID、版本和检索字段 |

### 像 `SELECT` 一样看 Milvus 的 `query` 和 `search`

先看一个普通 SQL 的意思：只看本工作区已发布的记录，只返回 ID 和标题。

```sql
SELECT id, title FROM runbook_chunks
WHERE workspace_id = 'demo-workspace' AND published = TRUE
LIMIT 5;
```

Milvus 用 `entities/query` 表达类似的标量查询。`filter` 对应 `WHERE`，`outputFields` 指定要返回的字段，不用发送向量。这里没指定排序，不能把前五条理解为最相似的五条。

```python
# 查本工作区已发布的卡片，最多取 5 条；不做相似度排名。
rows = call("entities/query", filter='workspace_id == "demo-workspace" and published == true',
            outputFields=["id", "title"], limit=5)
```

如果要问“哪几张和我的问题最像”，换成 `entities/search`，加上查询向量，仍保留相同过滤条件。

```python
# 在同一范围内按余弦相似度取前 5 条。
hits = call("entities/search", data=[query_vector], annsField="vector",
            filter='workspace_id == "demo-workspace" and published == true',
            searchParams={"metricType": "COSINE", "params": {}}, limit=5)
```

## 2. 从上传到返回结果：完整走一遍

假设上传《滚动发布连接排空》手册第 3 版，随后有人问“WebSocket 在旧实例退出时断开，先看什么”。下面是一条通用的 RAG 路径：

```mermaid
flowchart LR
    A[上传 Markdown] --> B[保存原文和版本]
    B --> C[按标题和步骤切块]
    C --> D[嵌入模型生成片段向量]
    D --> E[Milvus 写入 ID 向量和过滤字段]
    F[用户提问] --> G[应用鉴权并生成查询向量]
    G --> H[Milvus 过滤范围并查相似片段]
    E --> H
    H --> I[返回 ID 分数和所需字段]
    I --> J[应用回源核对版本和权限]
    B --> J
    J --> K[返回片段与引用或交给生成模型]
```

| 步骤 | 输入 → 输出 | 怎么检查没走偏 |
| --- | --- | --- |
| 上传与落库 | 文件 → 文档 ID、版本和原文 | 向量化失败也不能丢掉原文件；任务状态应能区分已上传和可检索 |
| 切块 | 原文 → 单条排障步骤、条件、标题路径与来源位置 | 不把“先停止接流，再等在途请求”切断；保留可回到原文的信息 |
| 向量化 | 片段文本 → 固定维度向量 | 文档与查询使用同一套兼容的模型和处理方式；同维度不代表不同模型可混用 |
| 写入 | 片段 ID、版本、工作区和向量 → Milvus 实体 | 保留写入状态、批次和稳定 ID；重试用幂等设计，不能假设重复 `insert` 就等同于更新 |
| 搜索 | 查询向量、工作区、发布状态、Top-K → 候选 | 范围来自服务端授权；进入排名前限定范围，而不是全库取前五后才隐藏别人的结果 |
| 返回 | 命中 ID 与分数 → 原文、引用和建议 | 回源核对文档版本与权限；数据库返回 5 个邻居，不代表找到了 5 条有效证据 |

**存正文还是只存 ID？** 存正文能少一次回源，但副本过时就可能引用旧步骤。只存 ID 和过滤字段，原文可以继续以业务库为准，但要算上回源耗时并处理 ID 已删除、版本不符的情况。两种都能用，先选一个明确的数据准本。

```python
# 写入一张已切好、已算出向量的卡片；这里用附录的 4 维样本。
call("entities/insert", data=[{
    "id": "drain-02", "workspace_id": "demo-workspace", "published": True,
    "title": "核对终止宽限期", "vector": [0.9, 0.1, 0, 0],
}])
```

## 3. 数据怎么存：集合、分区、分片和分段

### 3.1 一条记录和它的邻居

| 名词 | 大白话 | 例子与注意事项 |
| --- | --- | --- |
| Collection（集合） | 同一种卡片的柜子，接近一张表 | `runbook_chunks`；向量模型切换时可新建集合，验证后再切读 |
| Schema（结构） | 卡片统一要填哪些格子 | 指定主键、向量维度、字符串长度及动态字段策略 |
| Field（字段） | 卡片上的一个格子 | `workspace_id` 是字符串，`embedding` 是向量，`published` 是布尔值 |
| Entity（实体） | 一张卡片，即一条记录 | `drain-v3-step-02` 对应手册一段，而不是整本手册或一个 segment |
| Partition（分区） | 柜子里的逻辑隔间，可按设计限制搜索范围 | 例如分开活跃手册与历史语料；不要把逻辑隔间当成授权机制，也不要默认每个租户都要单独建分区 |
| Shard（分片） | 集合用于分摊写入的通道；常用主键哈希路由 | 不同片段可以走不同通道；与是否按工作区分区是两回事。分片不是查询副本 |
| Segment（分段） | 服务内部的一叠记录，是落盘、建索引和查询的基本管理单元 | 一叠可以包含很多手册的片段，有正在增长和已经封存的状态 |

**别把三个词混在一起**：应用把一本 Markdown 拆成步骤，这是**切块**；Milvus 决定写入走哪条通道，这是**分片**；内部把这批记录打包管理，这是**分段**。如果“检查终止信号”和“核对摘流传播”被切成上下文残缺的两段，调整 shard 数或索引参数救不了原文质量。

```python
# 类似查看表定义：核对集合字段、主键与向量维度。
description = call("collections/describe")
print(description)
```

```python
# 只返回指定分区内的记录；runbooks_current 必须已经创建并加载。
rows = call("entities/query", partitionNames=["runbooks_current"],
            filter='workspace_id == "demo-workspace"', outputFields=["id"], limit=5)
```

普通搜索由服务按 shard 和 segment 路由；应用可指定集合、分区或过滤条件，但不需要为了查一条手册指定它在哪个 segment。

### 3.2 服务端各部件管什么？

下图是 Milvus 2.5 集群的**逻辑职责图**，并非调用代码或固定容器清单。Standalone 会把核心职责合在单实例中，依赖和存储实现随部署配置而变；后续版本也可能合并或重新划分节点角色。

```mermaid
flowchart LR
    A[应用或 SDK] --> P[Proxy 接入和汇总]
    P --> C[协调组件 分配时间与调度]
    C --> M[元数据存储 如 etcd]
    P -->|写入| L[变更日志或消息存储]
    L --> D[Data Node 消费和持久化]
    D --> O[对象存储 数据和索引文件]
    O --> X[Index Node 或索引构建工作单元]
    X -->|写回索引| O
    C -. 调度 .-> D
    C -. 调度 .-> X
    C -. 分配与加载 .-> Q[Query Node 搜索和局部归并]
    L -->|消费增量| Q
    O -->|装载历史数据和索引| Q
    P -->|派发搜索| Q
    Q -->|局部候选| P
```

| 部件 | 负责什么 | 手册例子或故障信号 |
| --- | --- | --- |
| Proxy | 接入、请求校验、路由和最终结果汇总 | 应用只连服务端点，不需要知道某个手册分段在哪个节点；入口拥塞时先查请求与超时 |
| 协调职责 | 管理结构、变更时间、分段和查询节点分配，安排加载及索引任务 | 新版本写入后，查询仍要知道该用哪个分段视图 |
| 元数据存储 | 保存集合结构、状态、位置或消费进度等管理信息 | etcd 更像目录账本，不是正文和向量索引文件的仓库 |
| 变更日志 | 记录近期插入和删除，并让相关组件消费或恢复 | 数据节点与查询节点能按进度处理新增片段，不必等索引建好才开始同步 |
| 对象存储 | 持久化分段数据和索引文件，集群可用 S3 兼容存储等；Standalone 也可依配置用本地存储 | 原始向量、已封存数据和索引文件在这里；读取冷数据可能走 I/O |
| 索引节点或构建工作单元 | 读取已封存数据并构建索引，将产物持久化 | 重建 HNSW 挤占资源时，应看构建队列和 CPU/内存，不能只怪在线查询 |
| 查询节点 | 维护已加载的分段数据或索引，处理可见的新增数据，执行搜索和局部归并 | 查不到最新版本时既要看时间进度，也要看集合是否加载及分段是否就绪 |

## 4. 一次查询怎么跑：分头找，再合榜

例如搜索前 5 条证据。A 分段有连接排空记录，B 分段有就绪探针记录，另一个增长中的分段刚收到新版手册。服务不需要把所有向量发给客户端：各分段在约束下找自己的候选，再把候选比一次。

```mermaid
sequenceDiagram
    participant App as 应用后端
    participant Proxy as Milvus Proxy
    participant Query as 查询节点或分片查询负责人
    participant Storage as 持久化存储
    App->>Proxy: 向量、过滤、Top-K 和一致性要求
    Proxy->>Query: 按集合和分片派发搜索
    Note over Query,Storage: 集合装载阶段准备历史分段；通常不为每次查询重读全量
    opt 分段装载或需要读取数据
        Query->>Storage: 读取相关数据或索引文件
        Storage-->>Query: 分段数据
    end
    Query->>Query: 检查可见进度，按过滤条件搜索各分段
    Query->>Query: 对分段候选做局部 Reduce
    Query-->>Proxy: 返回局部候选和分数
    Proxy->>Proxy: 汇总各路候选，产生全局 Top-K
    Proxy-->>App: 返回 ID、分数及指定字段
    App->>App: 回源校对版本及引用
```

| 阶段 | 实际含义 | 如果出问题 |
| --- | --- | --- |
| 入站与路由 | 请求指定集合、向量字段、度量及过滤；代理按可用路由派发 | 字段错、维度错、集合错或请求发给不同 database，先排这些问题 |
| 分段内搜索 | 在符合版本可见性和条件的记录里执行搜索；已索引部分可走索引，小分段或增量可能走扫描等路径 | 看实际索引覆盖、过滤选择性，而不是仅看 collection 上配置的索引名 |
| Reduce（归并） | 把局部候选按同一度量合成全局结果，不是把各分段分数求平均 | 某一路候选没召回，归并不能凭空补出来；ANN 或过滤会改变候选规模 |
| 返回及回源 | 只取用得上的字段；需要正文时按 ID 回准本 | 应用可丢弃过时或越权的记录并明确降级；不要用扩大权限范围来补齐条数 |

举例：两个分段的最佳余弦分数分别是 0.93 和 0.91 时，0.93 排在 0.91 前。这里是 **COSINE 相似度越大越近**；换成 L2 距离就反过来，越小越近。不要拿不同度量、模型或数据库返回字段的名字相同，作为可以直接混排的依据。这两个分数仅用于讲解，不是本项目实测。

```python
# Reduce 的示意：合并本地榜单，再按余弦分数排序。真实搜索由 Milvus 完成。
local_hits = [("排空步骤", 0.93), ("探针步骤", 0.91)]
top_hits = sorted(local_hits, key=lambda hit: hit[1], reverse=True)[:5]
```

## 5. FLAT、HNSW、IVF：先懂找法，再调参数

按地图找最近的地铁站：可以逐个比距离，可以沿“附近站之间的路”走，也可以先选几个街区再在里面找。对应三种向量搜索方法：

| 类型 | 原理与参数 | 召回和查询延迟 | 构建与内存成本 | 排障手册里的用法 |
| --- | --- | --- | --- | --- |
| `FLAT` | 所有合规候选都与查询向量比较；不需要 HNSW/IVF 的近似参数 | 没有近似剪枝；候选越多通常要算得越久 | 没有图或倒排分桶，仍需保存并访问原始向量 | 小语料、选择性很强的过滤，或离线生成精确 Top-K 参照 |
| `HNSW` | 建多层近邻图。`M` 控制节点连接规模，`efConstruction` 控制建图探索宽度，查询 `ef` 控制搜索探索宽度 | 在其他条件相同时，把 `ef` 调大通常能提高索引召回，但可能增加耗时；不是一定更快 | 更多边要更多内存；更大的 `efConstruction` 通常令构建更重，适合单独测建索引与更新成本 | 规模变大、需要低延迟且资源允许时，用统一过滤范围与精确结果核对召回 |
| `IVF_FLAT` | 把向量聚到若干桶；`nlist` 是桶数，`nprobe` 是查询时访问的桶数；选中的桶里用原向量比较 | 访问更多桶通常更不易漏但会多算；桶划分、数据分布和过滤都会影响结果 | 需要训练分组并存桶结构，仍保留原向量；与 HNSW 的构建速度和内存差距取决于数据及配置 | 适合评测分桶策略是否能走得更快；不能只用默认桶数和一种过滤比例判断 |

参数可用性和边界以版本文档为准；例如查询 `ef` 要能够覆盖请求的 Top-K，`nprobe` 不应超过 `nlist`。`IVF_FLAT` 和 `FLAT` 名字都有 FLAT，但前者只在**选中的桶**里精确比较，并不保证全表的精确结果。

下面是最短的配置对照。建索引时为三个**不同的测试集合**分别选一组 `params`；搜索时传对应的 `searchParams`。数值只是演示参数位置，不是默认值、推荐值或实测配置。

```python
# 选一组传给 indexes/create 的 indexParams[0].params。
flat_build = {"index_type": "FLAT"}
hnsw_build = {"index_type": "HNSW", "M": 16, "efConstruction": 128}
ivf_build = {"index_type": "IVF_FLAT", "nlist": 64}
```

```python
# 选和实际索引匹配的一组传给 entities/search 的 searchParams。
flat_search = {"metricType": "COSINE", "params": {}}
hnsw_search = {"metricType": "COSINE", "params": {"ef": 64}}
ivf_search = {"metricType": "COSINE", "params": {"nprobe": 8}}
```

**怎么选：** 先用精确路径得到问题的前几名，再跑 ANN，把“找回精确前五多少条”和“找回人工标注证据多少条”分开算。例如近似结果和精确结果重合 4/5，只反映近似索引的损失，不能当回答正确率。排障资料里有些关键操作条件即使只漏一条也很重要，应抽查这类丢失，不只看平均分。实际 `M`、`efConstruction`、`ef`、`nlist`、`nprobe`、索引内存、构建时间和延迟：【待补：按代表数据与过滤形态制定参数矩阵后实测】。

## 6. 刚上传什么时候能搜到？

“上传显示成功但搜不到”可能是几种不同状态。把 **应用任务进度、Milvus 查询可见性、索引就绪** 分开记录，不要给一个叫“已入库”的状态承担三种含义。

| 状态或操作 | 大白话 | 是否等于资料已经能搜到？ |
| --- | --- | --- |
| `insert` 返回 | 数据库已接受插入并返回结果 | 读取能看到哪一版，还取决于集合已加载、数据消费进度和请求一致性；应用也可能还有其他分块在队列里 |
| Growing Segment | 新数据不断追加的分段 | 查询视图追上后可以搜索，无需等该分段先封存或建好持久化索引；执行路径依配置和版本 |
| Sealed Segment | 分段不再继续追加，进入持久化和后台管理流程 | 封存状态、数据落盘、索引构建是不同阶段；已封存但未索引的分段仍可能以扫描方式参与查询 |
| `flush` | 把流式数据推进持久化，促使相关增长分段封存 | 不保证近似索引构建完成，也不是每次上传后的必需步骤；频繁 flush 容易制造小分段 |
| Index build | 后台为适用分段生成索引文件 | `Finished` 和实际索引覆盖是两件事；检查索引行数及是否命中该索引 |
| `load` | 把集合或分区加载到可搜索的服务视图 | 查真实加载状态，而不只是已发出请求；已加载也不代表所有新变更已满足本次读的一致性要求 |

```python
# 批量导入后可以推进落盘；不是每插一条都调用。
call("collections/flush")
```

```python
# 请求加载后查状态；建好索引与集合加载要分别核对。
call("collections/load")
print(call("collections/get_load_state"))
```

### 四种一致性怎么选？

可以把服务进度理解为“账已经看到第几页”，查询的保证时间戳则是“至少要读到第几页”。视图落后于请求要求时，需要等到合适的进度；不同级别改变的是这个读要求，并不向 PostgreSQL 或上传队列要新资料。

| 设置 | 时间要求 | 举例 |
| --- | --- | --- |
| `Strong` | 要求查询视图追上该次读取需要的最新时间点，必要时等待 | 管理员提交后要核验刚删除的旧片段；源数据必须先成功同步到 Milvus |
| `Bounded` | 允许按配置在有限范围内读旧数据 | 手册先导入再开放搜索，业务容许一定更新迟滞；容忍窗口取决于配置 |
| `Eventually` | 不要求等待达到较新的时间点，允许返回尚未追上的视图 | 非关键浏览可以容忍短时间某个版本没出现；不用于承诺刚写就能读 |
| `Session` | 以客户端会话已知的最近写入时间为参照，支持同会话读到自己的写入 | 同一客户端上传后验证；不要假定切到别的进程或连接后仍继承该会话进度 |

```python
# 在授权范围内，用 Strong 按已知 ID 查记录；先确认看得见，再调搜索参数。
rows = call("entities/query", consistencyLevel="Strong",
            filter='id == "drain-02" and workspace_id == "demo-workspace"',
            outputFields=["id", "published"])
```

### 刚上传搜不到：按顺序排这六步

1. 应用侧确认片段已拆完、模型已返回向量、写入已确认；不要从上传 HTTP 成功推断入库成功。
2. 核对 `dbName`、collection、主键、向量字段和模型版本；按已知 ID 在授权范围内做标量查询，区分没写进去与没排进 Top-K。
3. 查集合/分区是否已加载、写入批次是否已被查询视图看到。在测试环境用 `Strong` 探测可见性；不能借此证明跨库更新已同步。
4. 核对过滤值和字段类型。例如 `published` 是布尔值，字符串 `"true"` 不能当成布尔 `true`。
5. 若标量查得到但向量搜不到，检查查询预处理、向量维度、度量、阈值、近似索引参数以及有效候选数。
6. 若 Milvus 返回了但界面没有，查回源版本与权限、应用重排和截断。写后可见时延预算：【待补：用应用提交时间、Milvus 确认时间和首次可搜时间分段测量】。

## 7. 常见故障的排查与接入建议

| 现象 | 第一轮检查 | 可操作的处理 |
| --- | --- | --- |
| 搜不到或返回不足 K | 标量按 ID 可见吗？过滤后的合规候选原本有几条？ | 对同一范围做精确基线，分辨数据缺失、过滤太严或近似召回损失；不去掉权限限制凑结果 |
| P95/P99 变高 | 分开记录嵌入、Milvus 调用、回源及生成；对齐读一致性、冷热和并发 | 查代理与查询节点的等待、分段数量、索引覆盖和资源用量；用同配置复跑并保留失败与超时 |
| 内存持续涨 | 是否加载了更多集合、分区或副本？是索引、向量还是后台构建占用？ | 记录空载、加载、稳定查询和构建峰值。评估释放不查询的集合、调整副本或资源配额并回测冷查询 |
| 有索引配置却没看到加速 | 查 `describe` 的索引类型和索引行数、集合负载状态、实际搜索路径 | 核对小分段建索引阈值，确认索引被实际使用，别把请求返回成功当构建完成 |
| 过滤结果不对 | 核对字段类型、空值、布尔组合、作用域及偏移排序 | 准备两个内容很像的工作区样本，验证不会越权；对照同范围的精确查询和合规 ID 集 |
| 返回已经删除或回退的手册 | 核对上游准本版本、同步队列积压、删改事件和查询一致性 | 用稳定主键和版本防止旧事件覆盖；回源阻断过期版本，演练重放、重建和回滚 |

```python
# 排查未加速：除了索引类型和状态，直接看实际索引行数。
for index in call("indexes/describe", indexName="vector_flat"):
    print(index["indexType"], index["indexState"], index["indexedRows"])
```

**独立向量库最好从接入当天就能重建。** 例如定义 PostgreSQL 为手册准本，变更事件带片段 ID、版本和操作；失败重试时不能用 v2 覆盖 v3，删除要能重放。换嵌入模型时建立新集合，核对覆盖率、排序和权限后切读，保留旧集合用于回退。线上监控阈值、容量、备份恢复目标：【待补：按真实工作负载和团队值班要求填写】。

## 8. 适用边界：什么时候值得独立部署？

| 场景 | 更适合先看什么 | 怎么判断 |
| --- | --- | --- |
| 本地学习、快速原型 | 独立沙盒；也可了解 Milvus Lite | Lite 的索引、并发和持久化能力随版本而异，不直接当 Standalone 或集群基准 |
| 语料较小，已经用 PostgreSQL 管权限、版本、原文与业务状态 | PostgreSQL + pgvector | 精确查询已满足目标，原文改了可以一起标记旧向量失效，少运维一套服务 |
| 向量检索成为独立工作负载，需要隔离业务库负载或独立扩容 | Milvus Standalone 或集群 | 用混合业务负载观察资源争用是否缓解，同时算上回源和同步成本；Standalone 与集群要分别验收 |
| 规模、并发和过滤复杂度都增长，需要特定索引或多节点部署 | 将 Milvus 纳入 PoC | 固定真实数据及召回要求，测索引是否生效、P50/P95/P99、QPS、导入、删除可见性和故障恢复 |

**没有一个通用的向量条数分界线。** 同样的总记录数，有的请求只查几十条，有的请求扫整个集合；同样的吞吐，也可能对尾延迟、更新新鲜度和内存有完全不同的要求。更有效的触发条件是现有方案持续不达标，且独立部署在同口径压测下确实改善目标。

项目案例见 [pgvector 与 Milvus 实验报告](01-pgvector与Milvus实验报告.md)：同一批向量，900 对查询的 Top-5 顺序完全一致；Milvus `Bounded` 静态查询平均快 3.00 ms，两次 `Strong` 查询则慢数百毫秒。Milvus 的实际索引行数为 0，测的是小分段扫描。现阶段项目继续用 pgvector，因为这点静态查询收益不值得多维护一个服务和一条同步链路。Qdrant [未实测，仅原理与工程对照](03-Qdrant介绍.md)。

## 9. 附录：带注释的 Python 示例与术语表

### 9.1 最小可运行示例：建集合、插入、建索引、加载、查询

前提：能访问一个 **Milvus Standalone 沙盒**，REST v2 可用。`MILVUS_URI` 默认 `http://127.0.0.1:19530`；如果容器用了随机宿主端口，指向实际端口。有认证时从环境注入 `MILVUS_TOKEN`，不写入代码。容器启动方式可参考 [本地实验复现](../examples/plugins/incident-copilot/evals/milvus-exact-benchmark.md)。将下列内容保存为 `milvus_demo.py` 后执行 `python3 milvus_demo.py`。

示例用 **4 维手写向量**，保证不装嵌入模型也能复现过滤结果；它们只是测试坐标，不代表文本语义或性能。接真知识库时，换成同一个嵌入模型和与之匹配的 `dim`，不要把手写向量混进生产集合。此代码已在 Milvus Standalone 2.5.27 的临时实例上验证。

```python
import json
import os
import uuid
from urllib.request import Request, urlopen

BASE_URL = os.getenv("MILVUS_URI", "http://127.0.0.1:19530").rstrip("/")
TOKEN = os.getenv("MILVUS_TOKEN")
# 每次用一个新名字。finally 只删除当前脚本亲手创建的沙盒集合。
COLLECTION = "runbook_demo_" + uuid.uuid4().hex


def call(path, **payload):
    """调用 REST v2；HTTP 成功后还检查 Milvus 自己的业务状态码。"""
    headers = {"Content-Type": "application/json"}
    if TOKEN:
        headers["Authorization"] = f"Bearer {TOKEN}"
    body = {"collectionName": COLLECTION, **payload}
    request = Request(
        BASE_URL + "/v2/vectordb/" + path,
        data=json.dumps(body).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    with urlopen(request, timeout=60) as response:
        result = json.load(response)
    if result.get("code") != 0:
        raise RuntimeError(f"{path}: {result.get('message', result.get('code'))}")
    return result.get("data")


def varchar(name, length, primary=False):
    """VARCHAR 需要显式声明长度；此处只在主键上设置 isPrimary。"""
    field = {"fieldName": name, "dataType": "VarChar",
             "elementTypeParams": {"max_length": str(length)}}
    if primary:
        field["isPrimary"] = True
    return field


schema = {
    "autoId": False,  # 由应用提供主键，方便按同一 ID 定位片段。
    "enableDynamicField": False,
    "fields": [
        varchar("id", 64, primary=True),
        varchar("workspace_id", 64),
        varchar("title", 160),
        {"fieldName": "published", "dataType": "Bool"},
        {"fieldName": "vector", "dataType": "FloatVector",
         "elementTypeParams": {"dim": "4"}},
    ],
}

rows = [
    {"id": "drain", "workspace_id": "demo-workspace", "published": True,
     "title": "Stop new traffic and drain in-flight requests", "vector": [0.9, 0.1, 0, 0]},
    {"id": "redis", "workspace_id": "demo-workspace", "published": True,
     "title": "Check Redis authentication", "vector": [0, 1, 0, 0]},
    # 两条更相似的反例：其他工作区、未发布。都不应该出现在返回结果里。
    {"id": "private", "workspace_id": "other-workspace", "published": True,
     "title": "Another workspace", "vector": [1, 0, 0, 0]},
    {"id": "draft", "workspace_id": "demo-workspace", "published": False,
     "title": "Unpublished draft", "vector": [1, 0, 0, 0]},
]

created = False
try:
    call("collections/create", schema=schema)
    created = True
    inserted = call("entities/insert", data=rows)
    assert inserted["insertCount"] == len(rows), inserted

    # 教学用：把这批写入推进持久化，再请求索引。不需要每条记录都 flush。
    call("collections/flush")
    call("indexes/create", indexParams=[{
        "fieldName": "vector",
        "indexName": "vector_flat",
        "metricType": "COSINE",
        "params": {"index_type": "FLAT"},
    }])
    call("collections/load")

    # 先看服务实际报告。这个迷你集合可能走扫描，不能拿来测索引性能。
    print("index:", call("indexes/describe", indexName="vector_flat"))

    # 固定的、假定已授权的工作区，仅供演示；不要拼接不可信用户输入。
    hits = call(
        "entities/search",
        data=[[1, 0, 0, 0]],
        annsField="vector",
        filter='workspace_id == "demo-workspace" and published == true',
        limit=2,
        outputFields=["title", "workspace_id", "published"],
        consistencyLevel="Strong",
        searchParams={"metricType": "COSINE", "params": {}},
    )
    assert [hit["id"] for hit in hits] == ["drain", "redis"], hits
    print("authorized hits:", json.dumps(hits, ensure_ascii=False, indent=2))
finally:
    if created:
        call("collections/drop")
```

预期输出显示 `drain` 第一、`redis` 第二，不应出现更近的 `private` 或 `draft`。如果索引状态有记录但 `indexedRows` 为 0，这段示例仍可以工作：验证的是集合、写入、过滤和返回顺序，不是索引性能。若遇到 API 或加载问题，先核对服务版本、就绪端点、认证和 `collections/get_load_state`，再看字段和请求；不应跳过过滤断言。

### 9.2 从示例过渡到真实系统

| 想扩展什么 | 该修改哪里 | 先验收什么 |
| --- | --- | --- |
| 从手写坐标换成真实嵌入 | `dim` 与输入数组；同步保存嵌入模型/版本以及片段 ID | 文档和查询向量来自兼容管线，旧向量不会混入 |
| 从 FLAT 比到 HNSW | 新集合按 `HNSW` 建索引，记录 `M`、`efConstruction`；搜索参数中设 `ef` | 实际索引覆盖、同范围精确 Top-K 与 ANN 召回、并发时延 |
| 从 FLAT 比到 IVF | 新集合用 `IVF_FLAT` 配 `nlist`；查询用 `nprobe` | 分组后各类过滤的召回、构建和加载成本 |
| 加真实工作区和文档版本 | 应用绑定权限与版本字段，回源验证授权，淘汰旧副本 | 模拟删改、重试和其他工作区近邻，能拒绝旧和越权证据 |

### 9.3 术语表

| 术语 | 一句话记住 |
| --- | --- |
| Embedding | 文字或图片的数字表示。数据库比较数字，不直接读懂事故含义。 |
| Metric | 相似度的尺子，例如 COSINE、L2 或 IP。度量变化时，分数方向与排序也可能变化。 |
| Schema / Field / Entity | 表格的设计 / 一列字段 / 一行数据。 |
| Partition / Shard / Segment | 业务逻辑隔间 / 写入分摊通道 / 内部的工作数据块。 |
| Top-K | 取相似候选的前 K 条，不承诺每条都有效。 |
| ANN | 近似最近邻。用少查一些候选换速度，需要检查漏掉哪些。 |
| Growing / Sealed | 正在接受追加的分段 / 不再接受追加的分段。 |
| Flush / Load | 推进持久化和封存 / 把集合或分区准备到查询视图。不是同一步。 |
| Guarantee timestamp | 本次读至少要求数据视图处理到的时间点；读要求和服务已跟进的进度需要匹配。 |
| Reduce | 把多个分段或节点的局部候选归并成全局 Top-K。 |

官方参考：[Milvus 2.5 核心组件](https://milvus.io/docs/v2.5.x/main_components.md)、[一致性级别](https://milvus.io/docs/v2.5.x/tune_consistency.md)、[索引总览](https://milvus.io/docs/v2.5.x/index.md)、[REST v2 创建集合](https://milvus.io/api-reference/restful/v2.5.x/v2/Collection%20(v2)/Create.md)。

## 10. 结论

Milvus 适合让向量检索独立部署、独立扩容和调优。以排障手册为例，应用负责切块、生成向量、鉴权和核对原文；Milvus 负责存向量并在授权条件下找候选。接入时先用精确查询做一个能解释的基线，再验证新资料什么时候可读、索引真的覆盖多少，以及失败时如何回源或降级。证明有收益之后再加独立服务，比先安装一个库、事后猜它解决了什么更稳妥。

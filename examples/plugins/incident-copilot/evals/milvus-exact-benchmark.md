# pgvector 与 Milvus 小语料精确检索对照（2026-12-29）

使用 PostgreSQL + pgvector 对比独立的 Milvus Standalone 2.5.27。50 篇手册共 450 个片段；两端搜索同样的 350 个正文候选和 512 维向量。Milvus 从核验后的 PostgreSQL 快照导入原向量；100 道冻结题每次运行只生成一次查询向量，随后两端共享该向量。每种设置运行 3 轮，按题交替谁先查询。取余弦 top 5，关闭生成，计时包含本地通信、响应解析和结果映射，不包含连接建立、向量化、导入及落盘。pgvector 使用现有 SQL 路径及其筛选条件；Milvus 用独立 collection 隔离同样的数据范围。

| Milvus 查询一致性 | pgvector 平均 / P95 | Milvus 平均 / P95 | 前五排序完全相同 |
| --- | ---: | ---: | ---: |
| `Strong`（初轮，默认服务配置） | 7.12 / 8.78 ms | 355.34 / 400.29 ms | 300/300 |
| `Strong`（同一实例设置下的复测） | 7.15 / 9.06 ms | 373.25 / 400.06 ms | 300/300 |
| `Bounded`（已完成导入的静态语料） | 7.27 / 9.67 ms | 4.26 / 6.62 ms | 300/300 |

88 道有标注题上各组 Recall@5 为 **82.20%**，首条相关为 **60/88**，Hit@5 为 **84/88**。三次完整运行的最大共同候选分数差均约 `1.0e-7`。这个结果说明在本语料上换服务并未改善余弦排序；`Bounded` 的查询更快，但一致性承诺不同。实验没有测并发写入下的新数据可见性，也没有把 Strong 时延拆到 Milvus 内部阶段。

Milvus 声明的索引是 `FLAT` / `COSINE`，但所有实测的 `indexedRows` 为 0，强一致计数验证 350 条均可见；这里报告的是**小分段扫描**，不能当作已经建成 FLAT 索引或 HNSW/IVF 的基准。默认配置的最小建索引分段行数为 1024；尝试调整临时实例设置后，仍未验证实际索引行，两个严格校验失败轮已保留。

默认 Strong 轮，350 条向量提交约 171 ms、flush 返回约 607 ms、请求建索引约 5 ms、加载及核验约 832 ms；这些是独立 Milvus 初始化的分段成本，不是与 PostgreSQL 导入同口径的比较。实验实例限 2 CPU、1200 MiB。查询完成且实验 collection 已清理后，Milvus/现有 PostgreSQL 两次 Docker 单点内存采样分别为 360.6/37.14 MiB、118.9/34.75 MiB；不能视为峰值或等价内存基准。Milvus 数据目录当时约 274–276 MiB，含服务与嵌入式 etcd 的开销。镜像约 896 MB，摘要 `sha256:ea3b924dfb2129fa2daca569eab657b4fcebc4baaed5706cf30d51e19d99b0c9`。

## 复现

使用专用、仅绑定回环地址的临时实例。确认服务就绪后，将实际映射端口传给评测；复用插件已有 `.env` 和专用数据库配置。

```sh
docker run -d --rm --name incident-copilot-milvus-bench --memory=1200m --cpus=2 \
  -e ETCD_USE_EMBED=true -e ETCD_DATA_DIR=/var/lib/milvus/etcd -e COMMON_STORAGETYPE=local \
  -p 127.0.0.1::19530 milvusdb/milvus:v2.5.27 milvus run standalone
docker exec incident-copilot-milvus-bench curl -fsS http://localhost:9091/healthz
docker port incident-copilot-milvus-bench 19530/tcp
MILVUS_PORT=$(docker port incident-copilot-milvus-bench 19530/tcp)
INCIDENT_COPILOT_MILVUS_URL="http://$MILVUS_PORT" pnpm --filter @multica/incident-copilot retrieval:benchmark-milvus
```

另设 `INCIDENT_COPILOT_MILVUS_CONSISTENCY=Bounded` 重跑一致性对照。脚本使用随机 collection 名并清理该 collection；实例用完可执行 `docker stop incident-copilot-milvus-bench`。三次完整运行原始结果分别保留在本地 `evals/results/` 下：

- `milvus-exact-2026-12-29T11-08-35-419Z/`（默认 Strong）
- `milvus-exact-2026-12-29T11-24-25-929Z/`（Strong 复测）
- `milvus-exact-2026-12-29T11-22-53-686Z/`（Bounded）

当前规模下，继续复用 pgvector 可以减少一个服务和一份数据同步；如果要评价独立向量库的规模收益，应扩大语料并验证真实索引，再对比并发吞吐，以及读写一致性和召回下降之间的取舍。

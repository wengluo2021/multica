import os
os.environ['OMP_NUM_THREADS'] = '1'
os.environ['OPENBLAS_NUM_THREADS'] = '1'
os.environ['TOKENIZERS_PARALLELISM'] = 'false'
import hashlib
import argparse
import json
import resource
import time
from pathlib import Path

started = time.perf_counter()
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

parser = argparse.ArgumentParser(description='Single-threaded local ONNX embedding smoke test')
parser.add_argument('--model-dir', type=Path, required=True)
args = parser.parse_args()
model_dir = args.model_dir
root = Path(__file__).resolve().parents[4]
tokenizer = Tokenizer.from_file(str(model_dir / 'tokenizer.json'))
tokenizer.no_truncation()
options = ort.SessionOptions()
options.intra_op_num_threads = 1
options.inter_op_num_threads = 1
options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
load_started = time.perf_counter()
session = ort.InferenceSession(str(model_dir / 'model.onnx'), sess_options=options, providers=['CPUExecutionProvider'])
load_seconds = time.perf_counter() - load_started
raw = (root / 'examples/plugins/incident-copilot/runbooks/database-pool-exhausted.md').read_text()
passage = raw.split('### DB-01：区分获取连接与执行查询超时\n', 1)[1].split('\n### DB-02', 1)[0].strip()
document = '手册：数据库连接池耗尽\n服务：order-api、payment-api、PostgreSQL\n章节：排查步骤 > DB-01：区分获取连接与执行查询超时\n\n' + passage
query = '支付服务一直拿不到数据库连接，怎么办？'
inputs = [('document', document), ('query', '为这个句子生成表示以用于检索相关文章：' + query)]
vectors = []
measurements = []
for label, text in inputs:
    before = time.perf_counter()
    encoded = tokenizer.encode(text)
    if len(encoded.ids) > 512:
        raise ValueError('Input exceeds 512 tokens; refusing silent truncation')
    values = {'input_ids': encoded.ids, 'attention_mask': encoded.attention_mask, 'token_type_ids': encoded.type_ids}
    feeds = {node.name: np.asarray([values[node.name]], dtype=np.int64) for node in session.get_inputs()}
    output = session.run(None, feeds)[0]
    if output.ndim != 3 or output.shape[2] != 512:
        raise ValueError(f'Unexpected hidden-state shape: {output.shape}')
    vector = output[0, 0, :].astype(np.float32)
    vector /= np.linalg.norm(vector)
    assert vector.shape == (512,) and np.isfinite(vector).all()
    vectors.append(vector)
    measurements.append({'input': label, 'tokens': len(encoded.ids), 'seconds': time.perf_counter() - before,
                         'dimensions': len(vector), 'norm': float(np.linalg.norm(vector))})
report = {
    'base_model': 'BAAI/bge-small-zh-v1.5',
    'artifact': 'Xenova/bge-small-zh-v1.5',
    'revision': '75c43b069aac4d136ba6bc1122f995fedcfd2781',
    'file': 'onnx/model_int8.onnx',
    'download_source': 'hf-mirror.com',
    'sha256': hashlib.sha256((model_dir / 'model.onnx').read_bytes()).hexdigest(),
    'model_bytes': (model_dir / 'model.onnx').stat().st_size,
    'onnxruntime': ort.__version__,
    'threads': 1, 'batch_size': 1, 'pooling': 'CLS + L2 normalization',
    'session_load_seconds': load_seconds,
    'measurements': measurements,
    'pair_cosine_similarity': float(np.dot(*vectors)),
    'process_seconds_before_save': time.perf_counter() - started,
    'peak_rss_mib': resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024,
    'note': 'Single pair smoke test, not retrieval accuracy evaluation; OS cache not cleared.',
}
np.save(model_dir / 'smoke-vectors.npy', np.stack(vectors))
(model_dir / 'smoke-result.json').write_text(json.dumps(report, ensure_ascii=False, indent=2))
print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)

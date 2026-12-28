"""Encode one document per JSON line using a pinned, single-threaded local model."""
import os

os.environ['OMP_NUM_THREADS'] = '1'
os.environ['OPENBLAS_NUM_THREADS'] = '1'
os.environ['TOKENIZERS_PARALLELISM'] = 'false'

import argparse
import hashlib
import json
from pathlib import Path
import resource
import sys
import time

import numpy as np
import onnxruntime as ort
import tokenizers
from tokenizers import Tokenizer


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--model-dir', type=Path, required=True)
    args = parser.parse_args()
    expected = {
        'model.onnx': 'b9837c19ce154ff0726d398ee77abbc03a7faf0476c6f93016c84e531be7ebb5',
        'tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
    }
    for name, digest in expected.items():
        if hashlib.sha256((args.model_dir / name).read_bytes()).hexdigest() != digest:
            raise ValueError(f'Unexpected artifact checksum: {name}')
    if (ort.__version__, np.__version__, tokenizers.__version__) != ('1.32.0', '2.5.5', '0.21.4'):
        raise ValueError('Install the pinned embedding-smoke-requirements.txt dependencies')
    tokenizer = Tokenizer.from_file(str(args.model_dir / 'tokenizer.json'))
    tokenizer.no_truncation()
    tokenizer.no_padding()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    session = ort.InferenceSession(str(args.model_dir / 'model.onnx'), sess_options=options,
                                   providers=['CPUExecutionProvider'])
    print(json.dumps({'ready': True}), flush=True)
    for line in sys.stdin:
        started = time.perf_counter()
        text = json.loads(line)['text']
        if not isinstance(text, str) or not text.strip():
            raise ValueError('Expected nonempty document text')
        encoded = tokenizer.encode(text)
        if len(encoded.ids) > 512:
            raise ValueError('Input exceeds 512 tokens; refusing silent truncation')
        values = {'input_ids': encoded.ids, 'attention_mask': encoded.attention_mask,
                  'token_type_ids': encoded.type_ids}
        feeds = {node.name: np.asarray([values[node.name]], dtype=np.int64)
                 for node in session.get_inputs()}
        output = session.run(None, feeds)[0]
        if output.shape != (1, len(encoded.ids), 512):
            raise ValueError('Unexpected hidden-state shape')
        vector = output[0, 0, :].astype(np.float32)
        norm = np.linalg.norm(vector)
        if not np.isfinite(vector).all() or not np.isfinite(norm) or norm <= 0:
            raise ValueError('Invalid model vector')
        vector /= norm
        print(json.dumps({'vector': vector.tolist(), 'tokens': len(encoded.ids),
                          'seconds': time.perf_counter() - started,
                          'peakRssMiB': resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024},
                         allow_nan=False), flush=True)


if __name__ == '__main__':
    main()

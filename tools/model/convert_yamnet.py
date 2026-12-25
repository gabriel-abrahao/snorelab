"""Convert the official YAMNet weights (Apache-2.0) to ONNX for the lab.

  curl -O https://storage.googleapis.com/audioset/yamnet.h5
  curl -O https://raw.githubusercontent.com/tensorflow/models/master/research/audioset/yamnet/yamnet_class_map.csv
  pip install numpy h5py onnx
  python convert_yamnet.py yamnet.h5 yamnet_class_map.csv ../../lab/public/models

Model:  waveform float32 [N, 15600] (16 kHz mono, -1..1; one window = 0.975 s, usual hop 7680)
     -> scores [N, 521] (sigmoid, already applied), embeddings [N, 1024]
The log-mel front end is part of the graph, so callers only cut windows.
"""
import csv, json, sys
from pathlib import Path
import h5py, numpy as np, onnx
from onnx import TensorProto as T, helper as H, numpy_helper as NH

src, classes, out = sys.argv[1], sys.argv[2], Path(sys.argv[3])
SR, WIN, HOP, NFFT, MELS, LO, HI = 16000, 400, 160, 512, 64, 125.0, 7500.0
W = {}
h5py.File(src, "r").visititems(lambda n, o: W.__setitem__(n, o[()]) if isinstance(o, h5py.Dataset) else None)
def weight(layer, kind):
    m = [v for k, v in W.items() if k.startswith(layer + "/") and k.split("/")[-1].split(":")[0] == kind]
    assert len(m) == 1, (layer, kind, len(m))
    return m[0].astype(np.float32)

nodes, inits = [], []
def const(name, a):
    inits.append(NH.from_array(np.asarray(a), name)); return name
def node(op, ins, outp, **kw):
    nodes.append(H.make_node(op, ins, [outp], name=outp, **kw)); return outp

# --- log-mel front end (matches tf.signal.stft / linear_to_mel_weight_matrix) ---
n = np.arange(WIN); k = np.arange(NFFT // 2 + 1)[:, None]
hann = 0.5 - 0.5 * np.cos(2 * np.pi * n / WIN)
ang = 2 * np.pi * k * n / NFFT
dft = np.concatenate([np.cos(ang) * hann, -np.sin(ang) * hann]).astype(np.float32)[:, None, :]
mel = lambda f: 1127.0 * np.log1p(np.asarray(f) / 700.0)
bins = mel(np.linspace(0, SR / 2, NFFT // 2 + 1)[1:])[:, None]
edges = np.linspace(mel(LO), mel(HI), MELS + 2)
tri = np.maximum(0, np.minimum((bins - edges[:-2]) / (edges[1:-1] - edges[:-2]),
                               (edges[2:] - bins) / (edges[2:] - edges[1:-1])))
melw = np.pad(tri, [[1, 0], [0, 0]]).astype(np.float32)
x = node("Unsqueeze", ["waveform", const("ax1", np.array([1], np.int64))], "wave3")
x = node("Conv", [x, const("dft", dft)], "stft", strides=[HOP], kernel_shape=[WIN])
bin_axis = const("split", np.array([257, 257], np.int64))
nodes.append(H.make_node("Split", [x, bin_axis], ["re", "im"], axis=1))
p = node("Add", [node("Mul", ["re", "re"], "re2"), node("Mul", ["im", "im"], "im2")], "power")
x = node("Transpose", [node("Sqrt", [p], "mag")], "mag_t", perm=[0, 2, 1])
x = node("MatMul", [x, const("melw", melw)], "mel")
x = node("Log", [node("Add", [x, const("eps", np.float32(0.001))], "mel_eps")], "logmel")
x = node("Unsqueeze", [x, "ax1"], "patch")   # [N,1,96,64]

# --- MobileNet body; batch norm (no scale) is folded into the convolutions ---
def conv(x, layer, stride, size, depthwise):
    w = weight(layer, "depthwise_kernel" if depthwise else "kernel").transpose((2, 3, 0, 1) if depthwise else (3, 2, 0, 1))
    beta, mean, var = (weight(layer + "/bn", s) for s in ("beta", "moving_mean", "moving_variance"))
    g = 1.0 / np.sqrt(var + 1e-4)
    ks = w.shape[2]
    pads = []
    for s in size:
        total = max((-(-s // stride) - 1) * stride + ks - s, 0); pads.append((total // 2, total - total // 2))
    y = node("Conv", [x, const(layer + "/w", (w * g[:, None, None, None]).astype(np.float32)),
                      const(layer + "/b", (beta - mean * g).astype(np.float32))], layer,
             strides=[stride] * 2, kernel_shape=[ks, ks], group=w.shape[0] if depthwise else 1,
             pads=[pads[0][0], pads[1][0], pads[0][1], pads[1][1]])
    return node("Relu", [y], layer + "/relu"), [-(-s // stride) for s in size]
size = [96, 64]
x, size = conv(x, "layer1/conv", 2, size, False)
for i, s in enumerate([1, 2, 1, 2, 1, 2, 1, 1, 1, 1, 1, 2, 1], 2):
    x, size = conv(x, f"layer{i}/depthwise_conv", s, size, True)
    x, size = conv(x, f"layer{i}/pointwise_conv", 1, size, False)
x = node("GlobalAveragePool", [x], "gap")
node("Flatten", [x], "embeddings", axis=1)
dense = sorted({k.split("/")[0] for k in W if k.split("/")[0] not in {f"layer{i}" for i in range(1, 15)}})
dense = [d for d in dense if any(k.startswith(d + "/") and "kernel" in k for k in W)]
assert len(dense) == 1, dense
x = node("Gemm", ["embeddings", const("fc/w", weight(dense[0], "kernel")), const("fc/b", weight(dense[0], "bias"))], "logits")
node("Sigmoid", [x], "scores")

g = H.make_graph(nodes, "yamnet", [H.make_tensor_value_info("waveform", T.FLOAT, ["N", 15600])],
                 [H.make_tensor_value_info("scores", T.FLOAT, ["N", 521]),
                  H.make_tensor_value_info("embeddings", T.FLOAT, ["N", 1024])], inits)
m = H.make_model(g, opset_imports=[H.make_opsetid("", 17)], ir_version=8)
m.doc_string = "YAMNet, Google, Apache-2.0. Converted from audioset/yamnet.h5."
onnx.checker.check_model(m, full_check=True)
out.mkdir(parents=True, exist_ok=True)
onnx.save(m, str(out / "yamnet.onnx"))
rows = list(csv.reader(open(classes)))[1:]
(out / "yamnet_classes.json").write_text(json.dumps([r[2] for r in rows]))

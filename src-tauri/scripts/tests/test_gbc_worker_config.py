import sys
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from gbc_worker import configure_torch_runtime, make_config, vlm_timeout_sec


class DeviceConfigTests(unittest.TestCase):
    def test_device_selection_applies_to_both_local_models(self):
        options = dict(api_endpoint='http://localhost/v1', api_key='', concurrency=1,
            request_interval_ms=-1, temperature=.3, max_tokens=-1, top_p=0,
            model_name='test', detector_path='detector', embedder_path='embedder',
            max_nodes=20, max_depth=3, image_size=1024)
        for device, expected in [('cuda', 'cuda:0'), ('cpu', 'cpu'), ('mps', 'mps')]:
            with self.subTest(device=device):
                config = make_config({**options, 'device': device})
                self.assertEqual(config['engines']['detect']['devices'], [expected])
                self.assertEqual(config['engines']['embed']['devices'], [expected])
                self.assertEqual(config['engines']['detect']['dtype'], 'float32')
                self.assertEqual(config['engines']['embed']['dtype'], 'float32')

                accel = make_config({**options, 'device': device, 'gpu_accel': True})
                self.assertNotIn('dtype', accel['engines']['detect'])
                self.assertEqual(accel['engines']['embed']['dtype'], 'float32')

    def test_vlm_timeout_config_supports_default_manual_and_unlimited(self):
        options = dict(api_endpoint='http://localhost/v1', api_key='', concurrency=1,
            request_interval_ms=-1, temperature=.3, max_tokens=-1, top_p=0,
            model_name='test', detector_path='detector', embedder_path='embedder',
            max_nodes=20, max_depth=3, image_size=1024, device='cpu')
        self.assertNotIn('timeout_s', make_config(options)['engines']['vlm'])
        self.assertEqual(make_config({**options, 'request_timeout_sec': 900})['engines']['vlm']['timeout_s'], 900.0)
        self.assertEqual(make_config({**options, 'request_timeout_sec': 0})['engines']['vlm']['timeout_s'], 86400.0)
        self.assertEqual(make_config({**options, 'request_timeout_sec': -1})['engines']['vlm']['timeout_s'], 86400.0)
        self.assertEqual(vlm_timeout_sec({}, for_httpx=True), 600.0)
        self.assertEqual(vlm_timeout_sec({'request_timeout_sec': 900}, for_httpx=True), 900.0)
        self.assertIsNone(vlm_timeout_sec({'request_timeout_sec': 0}, for_httpx=True))
        self.assertIsNone(vlm_timeout_sec({'request_timeout_sec': -1}, for_httpx=True))

    def _mock_runtime(self, unavailable=None):
        fake_torch = types.ModuleType('torch')
        fake_torch.set_float32_matmul_precision = Mock()
        fake_torch.backends = types.SimpleNamespace(cudnn=types.SimpleNamespace(allow_tf32=False))
        fake_torch.device = lambda d: types.SimpleNamespace(type=str(d).split(':')[0])

        probes = {'triton': lambda dev: None, 'compile': lambda dev: None}
        fake_registry = types.ModuleType('kohakugbc_models.kernels.registry')
        fake_registry.UNAVAILABLE = dict(unavailable or {})
        fake_registry.PROBES = probes
        fake_registry.load_backends = Mock()
        fake_registry.register_probe = lambda name, fn: probes.__setitem__(name, fn)

        fake_kernels = types.ModuleType('kohakugbc_models.kernels')
        fake_kernels.registry = fake_registry
        fake_models = types.ModuleType('kohakugbc_models')
        fake_models.kernels = fake_kernels
        modules = {
            'torch': fake_torch,
            'kohakugbc_models': fake_models,
            'kohakugbc_models.kernels': fake_kernels,
            'kohakugbc_models.kernels.registry': fake_registry,
        }
        return fake_torch, probes, modules

    def test_cuda_runtime_defaults_to_safe_eager_fp32_when_gpu_accel_is_off(self):
        fake_torch, probes, modules = self._mock_runtime()
        config = {'engines': {'detect': {'devices': ['cuda:0']}}}
        with patch.dict(sys.modules, modules):
            configure_torch_runtime(config, gpu_accel=False)

        fake_torch.set_float32_matmul_precision.assert_not_called()
        self.assertFalse(fake_torch.backends.cudnn.allow_tf32)
        self.assertIsNotNone(probes['triton']('cuda:0'))
        self.assertIsNotNone(probes['compile']('cuda:0'))
        self.assertIsNone(probes['compile']('cpu'))

    def test_cuda_runtime_enables_tf32_and_skips_compile_probe_without_triton(self):
        fake_torch, probes, modules = self._mock_runtime({'triton': 'ModuleNotFoundError: no triton'})
        config = {'engines': {'detect': {'devices': ['cuda:0']}}}
        with patch.dict(sys.modules, modules):
            configure_torch_runtime(config, gpu_accel=True)

        fake_torch.set_float32_matmul_precision.assert_called_once_with('high')
        self.assertTrue(fake_torch.backends.cudnn.allow_tf32)
        self.assertEqual(probes['compile']('cuda:0'), 'ModuleNotFoundError: no triton')
        self.assertIsNone(probes['compile']('cpu'))

    def test_cuda_runtime_keeps_triton_and_compile_enabled_when_gpu_accel_is_on_with_triton(self):
        fake_torch, probes, modules = self._mock_runtime()
        config = {'engines': {'detect': {'devices': ['cuda:0']}}}
        with patch.dict(sys.modules, modules):
            configure_torch_runtime(config, gpu_accel=True)

        fake_torch.set_float32_matmul_precision.assert_called_once_with('high')
        self.assertTrue(fake_torch.backends.cudnn.allow_tf32)
        self.assertIsNone(probes['triton']('cuda:0'))
        self.assertIsNone(probes['compile']('cuda:0'))

    def test_non_cuda_runtime_skips_cuda_tuning(self):
        with patch.dict(sys.modules, {'torch': None}):
            configure_torch_runtime({'engines': {'detect': {'devices': ['cpu']}}}, gpu_accel=True)
            configure_torch_runtime({'engines': {'detect': {'devices': ['mps']}}}, gpu_accel=True)


if __name__ == '__main__':
    unittest.main()

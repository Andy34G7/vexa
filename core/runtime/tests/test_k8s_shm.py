"""neu-meet patch 0026 — OFFLINE proof that RUNTIME_K8S_SHM_SIZE gives every spawned Pod a memory-backed /dev/shm.

The bot's Chromium runs without --disable-dev-shm-usage and needs ~2 GiB of shared memory (Teams especially). The
Docker backend sizes it with DOCKER_SHM_SIZE; on k8s a bare Pod gets the kubelet default (64 MiB), so the runtime has
to mount an emptyDir {medium: Memory} at /dev/shm. Unset, the Pod must be byte-identical to before.
"""
from __future__ import annotations

from runtime_kernel.k8s_backend import build_pod
from runtime_kernel.profiles import Runnable


def _pod(overlay_env: dict) -> dict:
    return build_pod(
        name="vexa-w1",
        workload_id="w1",
        runnable=Runnable(image="bot:tag"),
        env={"MEETING_ID": "1"},
        namespace="vexa",
        resources=None,
        overlay_env=overlay_env,
    )


def test_shm_mounted_when_set():
    pod = _pod({"RUNTIME_K8S_SHM_SIZE": "2Gi"})
    volumes = pod["spec"]["volumes"]
    assert {"name": "dshm", "emptyDir": {"medium": "Memory", "sizeLimit": "2Gi"}} in volumes
    container = pod["spec"]["containers"][0]
    assert {"name": "dshm", "mountPath": "/dev/shm"} in container["volumeMounts"]
    assert container["image"] == "bot:tag"          # the merge kept the generated container


def test_no_shm_when_unset():
    pod = _pod({})
    assert "volumes" not in pod["spec"]
    assert "volumeMounts" not in pod["spec"]["containers"][0]


def test_shm_coexists_with_scheduling():
    pod = _pod({"RUNTIME_K8S_SHM_SIZE": "2Gi", "RUNTIME_K8S_NODE_SELECTOR": '{"workload": "meet-bots"}'})
    assert pod["spec"]["nodeSelector"] == {"workload": "meet-bots"}
    assert any(v["name"] == "dshm" for v in pod["spec"]["volumes"])

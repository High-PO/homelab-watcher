# 헤드리스 Blender (PyPI bpy 모듈). GUI 없이 blender/build.py 로 모델을 만들고 glb 로 내보낸다.
FROM python:3.11-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \
      libgomp1 libxi6 libxxf86vm1 libxfixes3 libxrender1 libgl1 libxkbcommon0 libsm6 libegl1 \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir bpy==4.2.0
WORKDIR /work
ENTRYPOINT ["python"]

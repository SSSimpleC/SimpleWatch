/* The strip is one continuous swept, bevelled mesh. Only its camera, light
 * sources and film registration move; no per-frame scene graph or textures. */
const vertex = `
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute vec3 aFilm;
uniform float uTime;
uniform vec2 uLook;
varying vec3 vN;
varying vec3 vP;
varying vec3 vFilm;
mat2 tilt(float a) {float c=cos(a),s=sin(a);return mat2(c,s,-s,c);}
void main() {
  float t=uTime;
  mat2 ry=tilt(.13 + .17*sin(.48*t)+.22*uLook.x);
  mat2 rx=tilt(-.12 + .13*cos(.61*t)-.20*uLook.y);
  mat2 rz=tilt(.105 + .054*sin(.38*t));
  vec3 p=aPosition, n=aNormal;
  p.xz=ry*p.xz;n.xz=ry*n.xz;
  p.yz=rx*p.yz;n.yz=rx*n.yz;
  p.xy=rz*p.xy;n.xy=rz*n.xy;
  p.y+=.017*sin(.9*t);
  vP=p;vN=n;vFilm=aFilm;
  gl_Position=vec4(p.xy*.91,-p.z*.65,1.-p.z*.17);
}`;

const fragment = `
precision highp float;
uniform float uTime;
varying vec3 vN;
varying vec3 vP;
varying vec3 vFilm;
float band(float d, float width) { return exp(-d*d/(width*width)); }
float roundBox(vec2 p, vec2 b, float r) {
  vec2 d=abs(p)-b+r;
  return length(max(d,0.))+min(max(d.x,d.y),0.)-r;
}
void main() {
  vec3 n=normalize(vN);
  vec3 V=normalize(vec3(0.,0.,4.)-vP);
  if(dot(n,V)<0.) n=-n;
  float edge=abs(vFilm.y);
  float t=uTime;
  float run=vFilm.x*60. - .52*t;
  float face=abs(vFilm.z);
  vec2 hole=vec2(fract(run)-.5, (edge-.793)*1.97);
  float perforation=roundBox(hole, vec2(.217,.144), .048);
  if(perforation<0. && face>.78) discard;
  vec3 R=reflect(-V,n);
  float fres=pow(1.-clamp(dot(n,V),0.,1.), 2.);
  float phase=vFilm.x*6.283185;
  float colorMix=clamp(.48 + .70*vP.y-.32*vP.x+.19*sin(3.*phase+.18*t),0.,1.);
  vec3 cyan=vec3(.08,.70,.59);
  vec3 blue=vec3(.09,.31,.67);
  vec3 violet=vec3(.36,.29,.81);
  vec3 dye=mix(mix(violet,blue,smoothstep(-.6,.32,vP.y+.26*vP.x)),cyan,colorMix);
  float lamp=R.y+.48*R.x+.30*sin(phase*2.+.32*t);
  float strip=R.x-.31*R.z+.11*sin(t*.53);
  float room=.35+.24*sin(2.7*lamp-.3*t)+.18*sin(4.4*strip+1.)+.24*pow(abs(R.y),2.);
  float sheen=.54*band(lamp-.46,.21)+.44*band(strip+.67,.21)+.39*band(lamp+.86,.13);
  vec3 col=mix(vec3(.025,.08,.16),dye,clamp(.14+room*.68+fres*.36,0.,1.));
  col+=mix(dye,vec3(.79,.98,1.),.53)*sheen;
  col+=vec3(.09,.20,.28)*fres;
  col+=vec3(.12,.40,.57)*band(lamp+.08,.067);
  col+=vec3(.39,.69,.65)*band(strip-.57,.058);
  col+=vec3(.55,.98,.90)*band(lamp-.52,.021);
  col+=vec3(.81,.89,1.)*band(lamp+.87,.014);
  float film=fract(run/5.);
  float frame=min(film,1.-film);
  float windowMask=1.-smoothstep(.574,.598,edge);
  float seam=1.-smoothstep(.008,.014,frame);
  float reflected=band(vFilm.y+.29*sin(phase*3.-t*.34)+.16,.41);
  col=mix(col,col*.63+dye*.18+vec3(.02,.085,.105)*reflected,windowMask);
  col*=1.-.31*windowMask*seam;
  col+=vec3(.62,.92,1.)*(.24*band(edge-.6,.01)+.20*band(edge-.924,.009)+.36*band(perforation-.02,.029));
  col+=vec3(.42,.67,.91)*(.45+.55*sin(phase*8.+t*.47))*band(edge-.96,.016);
  float flash=band(1.-cos(phase-t*.52-.45-.3*vFilm.y),.044);
  col+=mix(vec3(.28,.78,1.),vec3(.9,1.,.88),colorMix)*flash*(.28+.75*edge);
  col=mix(col,vec3(.005,.03,.08)+dye*.39+vec3(.30,.48,.62)*(.22+sheen)+.22*fres,1.-smoothstep(.01,.95,face));
  col+=vec3(.79,.97,1.)*band(edge-.994,.009)*.58;
  // Soft shoulder keeps the moving reflection below paper white.
  col=col/(1.+.44*max(vec3(0.),col-.52));
  col*=1.-.18*windowMask*(1.-sheen);
  gl_FragColor=vec4(col,1.);
}`;

type Vec = [number, number, number];
function normal(v: Vec): Vec {
  const l = Math.hypot(...v) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
function cross(a: Vec, b: Vec): Vec {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
function geometry() {
  const data: number[] = [],
    indices: number[] = [];
  const steps = 360;
  // Cross section, walking around the two polished faces and their four bevels.
  const section = [
    [-1, 0, -1, 0],
    [-0.996, 0.72, -0.96, 0.23],
    [-0.969, 0.955, -0.45, 0.89],
    [-0.936, 1, -0.15, 0.99],
    [0, 1.2, 0, 1],
    [0.936, 1, 0.15, 0.99],
    [0.969, 0.955, 0.45, 0.89],
    [0.996, 0.72, 0.96, 0.23],
    [1, 0, 1, 0],
    [0.996, -0.72, 0.96, -0.23],
    [0.969, -0.955, 0.45, -0.89],
    [0.936, -1, 0.15, -0.99],
    [0, -1.2, 0, -1],
    [-0.936, -1, -0.15, -0.99],
    [-0.969, -0.955, -0.45, -0.89],
    [-0.996, -0.72, -0.96, -0.23],
  ] as const;
  const count = section.length;
  let previous: Vec | undefined;
  let length = 0;
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * 2 * Math.PI;
    const c = Math.cos(a),
      s = Math.sin(a);
    const c2 = Math.cos(2 * a),
      s2 = Math.sin(2 * a);
    const center: Vec = [
      0.676 * (c + 0.167 * c2) - 0.105,
      0.688 * (s - 0.167 * s2),
      0.148 * Math.sin(2 * a + 0.74) + 0.079 * Math.sin(3 * a - 1.1),
    ];
    const tangent = normal([
      0.676 * (-s - 0.334 * s2),
      0.688 * (c - 0.334 * c2),
      0.296 * Math.cos(2 * a + 0.74) + 0.237 * Math.cos(3 * a - 1.1),
    ]);
    const out = normal([tangent[1], -tangent[0], 0]);
    const axis = cross(out, tangent);
    const twist =
      0.16 + 0.85 * Math.sin(a + 0.68) + 0.44 * Math.sin(3 * a + 0.36);
    const u = Math.cos(twist),
      v = Math.sin(twist);
    const width = 0.179 + 0.019 * Math.sin(3 * a - 0.34);
    if (previous)
      length += Math.hypot(...center.map((x, k) => x - previous![k]!));
    previous = center;
    for (let j = 0; j < count; j++) {
      const [across, depth, nw, nd] = section[j]!;
      for (let k = 0; k < 3; k++) {
        const w = out[k]! * u + axis[k]! * v;
        const h = -out[k]! * v + axis[k]! * u;
        data.push(center[k]! + width * across * w + 0.026 * depth * h);
      }
      for (let k = 0; k < 3; k++) {
        data.push(out[k]! * (u * nw - v * nd) + axis[k]! * (v * nw + u * nd));
      }
      data.push(length, across, depth);
      if (i < steps) {
        const p = i * count + j,
          q = i * count + ((j + 1) % count);
        indices.push(p, q, p + count, q, q + count, p + count);
      }
    }
  }
  for (let i = 6; i < data.length; i += 9) data[i] = data[i]! / length;
  return {
    vertices: new Float32Array(data),
    indices: new Uint16Array(indices),
  };
}

function renderer(gl: WebGLRenderingContext) {
  const program = gl.createProgram();
  if (!program) return null;
  for (const [kind, src] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(kind);
    if (!shader) {
      gl.deleteProgram(program);
      return null;
    }
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  const buffer = gl.createBuffer(),
    index = gl.createBuffer();
  if (!buffer || !index) {
    gl.deleteBuffer(buffer);
    gl.deleteBuffer(index);
    gl.deleteProgram(program);
    return null;
  }
  const { vertices, indices } = geometry();
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
  for (const [i, name] of ["aPosition", "aNormal", "aFilm"].entries()) {
    const location = gl.getAttribLocation(program, name);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 3, gl.FLOAT, false, 36, i * 12);
  }
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  const time = gl.getUniformLocation(program, "uTime"),
    look = gl.getUniformLocation(program, "uLook");
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.clearColor(0, 0, 0, 0);
  return {
    draw(t: number, x: number, y: number) {
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.uniform1f(time, t);
      gl.uniform2f(look, x, y);
      gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
    },
    dispose() {
      gl.deleteProgram(program);
      gl.deleteBuffer(buffer);
      gl.deleteBuffer(index);
    },
  };
}

export function mountFilm(canvas: HTMLCanvasElement) {
  const host = canvas.parentElement?.parentElement;
  if (!host) return;
  const gl = canvas.getContext("webgl", {
    alpha: true,
    antialias: true,
    depth: true,
    powerPreference: "low-power",
    premultipliedAlpha: true,
  });
  if (!gl) return;
  let engine = renderer(gl);
  if (!engine) return;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  // The actual time drives the optics. After interaction settles, a slowly
  // rotating film only needs 30 draws/s, even on a 120 Hz display. Retain
  // sub-frame fractions so a late callback doesn't skip a second frame.
  let responsiveUntil = performance.now() + 4_000;
  let nextDraw = 0;
  let raf = 0,
    last = 0,
    t = 0,
    x = 0,
    y = 0,
    aimX = 0,
    aimY = 0,
    visible = true;
  const animate = () =>
    visible &&
    document.visibilityState !== "hidden" &&
    !reduced.matches &&
    host.dataset.paused !== "true";
  const draw = (now: number) => {
    raf = 0;
    if (!engine || !animate()) return;
    if (now + 0.65 >= nextDraw) {
      const frameMs = 1000 / (now < responsiveUntil ? 60 : 30);
      nextDraw = Math.max(nextDraw + frameMs, now + frameMs * 0.5);
      const elapsed = now - last;
      const dt = last ? Math.min(0.064, elapsed * 0.001) : 0;
      t += dt;
      last = now;
      x += (aimX - x) * (1 - Math.exp(-dt * 4));
      y += (aimY - y) * (1 - Math.exp(-dt * 4));
      engine.draw(t, x, y);
    }
    raf = requestAnimationFrame(draw);
  };
  const sync = () => {
    cancelAnimationFrame(raf);
    last = 0;
    nextDraw = 0;
    if (!engine || !visible || document.hidden) return;
    const side = Math.round(
      Math.min(
        1200,
        canvas.clientWidth * Math.max(1.35, Math.min(devicePixelRatio, 1.85)),
      ),
    );
    if (side < 2) return;
    if (canvas.width !== side || canvas.height !== side) {
      canvas.width = side;
      canvas.height = side;
    }
    engine.draw(t, x, y);
    canvas.dataset.ready = "true";
    if (animate()) raf = requestAnimationFrame(draw);
  };
  const wake = () => {
    if (performance.now() >= responsiveUntil) nextDraw = 0;
    responsiveUntil = performance.now() + 2_000;
  };
  const move = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || !animate()) return;
    wake();
    aimX = (event.clientX / innerWidth) * 2 - 1;
    aimY = (event.clientY / innerHeight) * 2 - 1;
  };
  const lost = (e: Event) => {
    e.preventDefault();
    delete canvas.dataset.ready;
    cancelAnimationFrame(raf);
    engine = null;
  };
  const restored = () => {
    engine = renderer(gl);
    sync();
  };
  const resize = new ResizeObserver(sync);
  const onscreen = new IntersectionObserver(([entry]) => {
    visible = !!entry?.isIntersecting;
    sync();
  });
  const motion = new MutationObserver(sync);
  motion.observe(host, { attributes: true, attributeFilter: ["data-paused"] });
  resize.observe(canvas);
  onscreen.observe(canvas);
  window.addEventListener("pointermove", move, { passive: true });
  window.addEventListener("pointerdown", wake, { passive: true });
  window.addEventListener("keydown", wake);
  document.addEventListener("visibilitychange", sync);
  reduced.addEventListener("change", sync);
  canvas.addEventListener("webglcontextlost", lost);
  canvas.addEventListener("webglcontextrestored", restored);
  sync();
  return () => {
    cancelAnimationFrame(raf);
    motion.disconnect();
    resize.disconnect();
    onscreen.disconnect();
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerdown", wake);
    window.removeEventListener("keydown", wake);
    document.removeEventListener("visibilitychange", sync);
    reduced.removeEventListener("change", sync);
    canvas.removeEventListener("webglcontextlost", lost);
    canvas.removeEventListener("webglcontextrestored", restored);
    engine?.dispose();
    engine = null;
    delete canvas.dataset.ready;
  };
}

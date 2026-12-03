import { type Vec3 } from '../lib/coordinates3d.ts';
import { compileProgram } from './gl.ts';

const characters = '0123456789-+.exyz';
const glyphWidth = 14;
const glyphHeight = 19;

export interface AxisLabel {
  text: string;
  x: number;
  y: number;
  depth: number;
  color: Vec3;
}

const VERT = `#version 300 es
layout(location=0) in vec3 aPosition;
layout(location=1) in vec2 aUv;
layout(location=2) in vec3 aColor;
out vec2 vUv;
out vec3 vColor;
void main() {
  vUv = aUv;
  vColor = aColor;
  gl_Position = vec4(aPosition, 1.0);
}
`;

const FRAG = `#version 300 es
precision highp float;
uniform sampler2D uGlyphs;
uniform bool uOccluded;
uniform vec3 uFadeColor;
in vec2 vUv;
in vec3 vColor;
out vec4 outColor;
void main() {
  float ink = texture(uGlyphs, vUv).a;
  if (ink < 0.01) discard;
  vec3 color = uOccluded ? mix(vColor, uFadeColor, 0.32) : vColor;
  outColor = vec4(color, ink * (uOccluded ? 0.42 : 0.96));
}
`;

/** 在 WebGL（浏览器图形接口）中复用一张单通道高超采样字形表，让刻度参与曲面深度测试并保持纯净锐利。 */
export class AxisLabels3D {
  private readonly program: WebGLProgram;
  private readonly atlas: WebGLTexture;
  private readonly vao: WebGLVertexArrayObject;
  private readonly buffer: WebGLBuffer;
  private readonly occluded: WebGLUniformLocation | null;
  private readonly fadeColor: WebGLUniformLocation | null;
  private readonly widths: number[];

  constructor(private readonly gl: WebGL2RenderingContext) {
    this.program = compileProgram(gl, VERT, FRAG);
    this.occluded = gl.getUniformLocation(this.program, 'uOccluded');
    this.fadeColor = gl.getUniformLocation(this.program, 'uFadeColor');
    const canvas = document.createElement('canvas');
    const scale = 4;
    canvas.width = glyphWidth * characters.length * scale;
    canvas.height = glyphHeight * scale;
    const ctx = canvas.getContext('2d')!;
    ctx.scale(scale, scale);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#fff';
    this.widths = Array.from(characters, (ch, i) => {
      const isAxis = i >= characters.length - 3;
      ctx.font = isAxis
        ? 'italic 700 14px ui-sans-serif, system-ui, -apple-system, sans-serif'
        : '600 11.5px ui-sans-serif, system-ui, -apple-system, sans-serif';
      ctx.fillText(ch, (i + 0.5) * glyphWidth, glyphHeight / 2);
      return ctx.measureText(ch).width;
    });
    this.atlas = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.atlas);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    this.vao = gl.createVertexArray()!;
    this.buffer = gl.createBuffer()!;
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 32, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 32, 20);
    gl.bindVertexArray(null);
  }

  width(text: string): number {
    return [...text].reduce((width, ch) => width + this.widths[characters.indexOf(ch)], 0);
  }

  draw(labels: AxisLabel[], w: number, h: number, fade: Vec3): void {
    if (!labels.length) return;
    const { gl } = this;
    const vertices: number[] = [];
    for (const { text, x, y, depth, color } of labels) {
      let left = x - this.width(text) / 2;
      for (const ch of text) {
        const index = characters.indexOf(ch);
        if (index < 0) continue;
        const center = left + this.widths[index] / 2;
        const x0 = (2 * (center - glyphWidth / 2)) / w - 1;
        const x1 = x0 + (2 * glyphWidth) / w;
        const y0 = 1 - (2 * (y - glyphHeight / 2)) / h;
        const y1 = y0 - (2 * glyphHeight) / h;
        const u0 = index / characters.length;
        const u1 = (index + 1) / characters.length;
        for (const [px, py, u, v] of [
          [x0, y0, u0, 0],
          [x0, y1, u0, 1],
          [x1, y0, u1, 0],
          [x1, y0, u1, 0],
          [x0, y1, u0, 1],
          [x1, y1, u1, 1],
        ])
          vertices.push(px, py, depth, u, v, ...color);
        left += this.widths[index];
      }
    }
    gl.useProgram(this.program);
    gl.uniform3f(this.fadeColor, ...fade);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.atlas);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(vertices), gl.DYNAMIC_DRAW);
    for (const hidden of [false, true]) {
      gl.depthFunc(hidden ? gl.GREATER : gl.LEQUAL);
      gl.uniform1i(this.occluded, hidden ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, vertices.length / 8);
    }
    gl.depthFunc(gl.LEQUAL);
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }
}

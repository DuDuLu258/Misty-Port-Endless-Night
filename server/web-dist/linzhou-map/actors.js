const ink = "#17191c";

function shape(ctx, path, fill, stroke = ink) {
  const outline = new Path2D(path);
  ctx.fillStyle = fill;
  ctx.fill(outline);
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 0.8;
    ctx.stroke(outline);
  }
}

function shade(ctx, x, y, dark, light) {
  const color = ctx.createLinearGradient(-x, -y, x, y);
  color.addColorStop(0, light);
  color.addColorStop(1, dark);
  return color;
}

export function paintActor(ctx, actor, scale, time) {
  const singer = actor.style === "singer";
  const inspector = actor.style === "inspector";
  const boatman = ["boatman", "clerk"].includes(actor.style);
  const profile = actor.look === "left" || actor.look === "right";
  const back = actor.look === "up";
  const step = actor.moving ? Math.sin(time / 85) : 0;
  const bob = actor.moving ? Math.abs(step) * 1.6 : Math.sin(time / 800) * 0.42;
  const [x, y] = actor.at;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  const shadow = ctx.createRadialGradient(0, 0, 0, 0, 0, 27);
  shadow.addColorStop(0, "#090a0bcc");
  shadow.addColorStop(1, "#090a0b00");
  ctx.save();
  ctx.scale(1, 0.26);
  ctx.fillStyle = shadow;
  ctx.fillRect(-29, -28, 58, 56);
  ctx.restore();
  ctx.translate(0, -bob);
  if (actor.look === "left") ctx.scale(-1, 1);

  const cloth = shade(
    ctx,
    16,
    44,
    singer
      ? "#4d1a23"
      : inspector
        ? "#25243c"
        : boatman
          ? "#323b21"
          : "#233338",
    singer
      ? "#a04f47"
      : inspector
        ? "#5d6284"
        : boatman
          ? "#798454"
          : "#587074",
  );
  const sleeve = shade(
    ctx,
    17,
    44,
    singer ? "#432527" : "#243034",
    singer ? "#8c5449" : "#5d6968",
  );
  const skin = shade(ctx, 9, 95, "#8a5143", "#efb890");
  const leg = profile ? 3 : 7;
  for (const side of [-1, 1]) {
    const swing = step * side;
    ctx.save();
    ctx.translate(
      side * leg + (profile ? swing * 6 : 0),
      -Math.max(0, swing) * 5,
    );
    shape(
      ctx,
      "M-6 -35L6 -35 4 -9 6 -2 0 1 -7 -1 -7 -12Z",
      singer ? "#412b2b" : "#282b2c",
    );
    shape(
      ctx,
      "M-6 -8L4 -8 8 -4 9 -1 3 1 -7 1 -8 -3Z",
      shade(ctx, 6, 3, "#161619", "#56413a"),
    );
    ctx.restore();
  }

  ctx.save();
  ctx.translate(profile ? -9 : -16, -61);
  ctx.rotate(step * 0.19);
  shape(ctx, "M-3 -8Q-10 -10 -11 2L-9 21Q-6 25 -2 21L2 7Z", sleeve);
  shape(ctx, "M-9 19L-3 20 -1 25Q-4 30 -8 27Z", skin);
  ctx.restore();

  shape(
    ctx,
    profile
      ? "M-8 -77Q3 -79 11 -68L12 -54 7 -41 12 -24Q3 -18 -12 -24L-15 -44 -10 -62Z"
      : "M-6 -77L6 -77Q18 -72 21 -63L16 -52 12 -50 17 -23Q5 -16 -16 -23L-12 -50 -19 -55 -20 -64Q-17 -73 -6 -77Z",
    cloth,
  );
  if (singer) {
    shape(
      ctx,
      "M-7 -76Q-3 -67 9 -73L15 -65Q11 -57 -10 -58L-17 -64Z",
      "#c09a7d",
    );
    shape(ctx, "M2 -58L5 -57 8 -34 4 -33Z", "#ce8c6a", null);
    for (const [fx, fy] of [
      [-4, -53],
      [6, -44],
      [-4, -36],
      [4, -27],
    ]) {
      shape(ctx, `M${fx} ${fy - 2}l3 2 -3 2 -3 -2Z`, "#dcaa7d", null);
    }
  } else if (inspector) {
    shape(
      ctx,
      "M-16 -70L-7 -73 -5 -68 -16 -65Z M7 -72L17 -67 15 -63 6 -67Z",
      "#a88f58",
    );
    shape(ctx, "M-13 -62L13 -61 13 -57 -13 -58Z", "#34343c");
    shape(ctx, "M-13 -46L13 -47 14 -43 -13 -42Z", "#463c34");
    if (!back) {
      shape(ctx, "M8 -61l4 2 -1 5 -3 1 -2 -3Z", "#cfac64");
      for (const y of [-56, -51, -39, -33])
        shape(ctx, `M0 ${y}l2 -1 1 2 -2 1Z`, "#c7a46b", null);
    }
  } else if (boatman) {
    shape(ctx, "M-11 -74Q3 -64 12 -73L15 -66Q3 -56 -12 -65Z", "#a48a56");
    shape(ctx, "M4 -66L8 -63 8 -42 3 -44Z", "#ad9059");
    shape(ctx, "M-14 -46Q0 -42 12 -47L13 -43Q0 -38 -14 -42Z", "#625841");
  } else if (back) {
    shape(
      ctx,
      "M-15 -68Q-4 -57 15 -70L12 -62 4 -57 -1 -23 -3 -55Z",
      "#2b4245",
      null,
    );
    shape(ctx, "M-12 -50L13 -50 13 -47 -13 -47Z", "#3a4642");
  } else {
    shape(
      ctx,
      "M-11 -71L-5 -77 0 -66 6 -76 13 -70 6 -58 1 -61 -4 -57Z",
      "#819391",
    );
    shape(ctx, "M-3 -71L5 -72 7 -64 -1 -61 -6 -65Z", "#c7b394");
    shape(ctx, "M-14 -69L-10 -71 17 -35 14 -32Z", "#795840");
    shape(
      ctx,
      "M8 -42L17 -44 22 -39 22 -26 10 -24 6 -27Z",
      shade(ctx, 17, 26, "#45332b", "#ae7b4d"),
    );
    shape(ctx, "M7 -39L19 -40 22 -35 10 -32Z", "#9a7449");
    shape(ctx, "M13 -35L16 -36 16 -33 13 -32Z", "#e6bd73", null);
    for (const y of [-55, -48, -41, -34])
      shape(ctx, `M0 ${y}l2 -1 1 2 -2 1Z`, "#d1b384", null);
  }

  ctx.save();
  ctx.translate(profile ? 8 : 15, -62);
  ctx.rotate(-step * 0.24);
  shape(ctx, "M-5 -9Q4 -10 7 -4L7 9 4 21 -3 20 -5 11 -6 1Z", sleeve);
  shape(ctx, "M-3 18L4 19 4 25Q0 29 -4 25Z", skin);
  ctx.restore();

  shape(ctx, "M-5 -81L5 -83 8 -72Q0 -68 -7 -73Z", skin);
  const hair = shade(ctx, 10, 30, "#282126", "#593c35");
  if (back) {
    shape(
      ctx,
      "M-11 -93Q-10 -107 4 -105Q14 -104 13 -91L9 -80Q0 -76 -9 -81Z",
      hair,
    );
  } else {
    shape(
      ctx,
      profile
        ? "M-11 -94Q-8 -104 4 -104Q9 -103 11 -97L11 -92 15 -87 11 -85 11 -81Q4 -76 -5 -81L-9 -85Z"
        : "M-11 -93Q-11 -104 2 -104Q13 -103 12 -93L10 -84Q7 -77 0 -77Q-8 -78 -10 -85Z",
      skin,
    );
    shape(
      ctx,
      profile
        ? "M4 -93L9 -93 9 -91 5 -91Z"
        : "M-8 -93L-3 -93 -3 -91 -7 -91ZM3 -93L8 -93 7 -91 3 -91Z",
      "#2f2023",
      null,
    );
    shape(
      ctx,
      profile ? "M8 -83L11 -83 10 -82 8 -82Z" : "M-3 -83L4 -83 3 -82 -2 -82Z",
      singer ? "#9b4645" : "#80584d",
      null,
    );
  }
  if (singer) {
    shape(
      ctx,
      "M-13 -94Q-15 -105 -4 -109Q9 -112 14 -101L13 -91 9 -98 5 -104Q-1 -96 -13 -94Z",
      hair,
    );
    shape(ctx, "M-10 -99Q-19 -97 -17 -86Q-16 -80 -10 -82L-8 -91Z", hair);
    shape(ctx, "M-11 -85q5 2 3 6q-4 3 -5 -2Z", "#e9b974");
  } else if (inspector) {
    shape(
      ctx,
      "M-14 -102L-13 -110Q-3 -117 12 -110L14 -101Z",
      shade(ctx, 11, 32, "#292a41", "#686b81"),
    );
    shape(ctx, "M-13 -104L13 -104 15 -100 -13 -99Z", "#4a3d35");
    shape(ctx, "M-13 -101Q3 -102 17 -101Q20 -96 6 -95L-12 -97Z", "#272b37");
    if (!back) shape(ctx, "M-2 -108l4 -1 2 3 -3 2 -3 -1Z", "#e4bc70");
  } else if (boatman) {
    shape(
      ctx,
      "M-13 -98Q-15 -108 -7 -111L7 -110Q14 -107 13 -98Z",
      shade(ctx, 13, 26, "#413e2e", "#87805a"),
    );
    shape(ctx, "M-13 -100Q4 -101 12 -98L17 -96Q5 -93 -13 -97Z", "#595944");
  } else {
    shape(
      ctx,
      "M-11 -101L-9 -113Q-5 -116 0 -114L4 -115Q10 -114 12 -102Z",
      shade(ctx, 11, 32, "#243439", "#617175"),
    );
    shape(ctx, "M-10 -104L12 -105 13 -100 -11 -99Z", "#654c39");
    shape(
      ctx,
      "M-19 -101Q-6 -105 14 -104Q23 -103 19 -99Q10 -94 -13 -96Q-21 -97 -19 -101Z",
      "#364b51",
    );
    shape(ctx, "M-16 -100Q-8 -103 3 -102L2 -101 -15 -99Z", "#8a9c93", null);
  }
  ctx.restore();
}

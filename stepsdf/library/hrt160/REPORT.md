# Haas HRT160 Rotary Table — conversion report

Source `HRT160_STEP_10-2020.STEP` (sha256 `851804acb9d98230…`). Exactness tolerance 0.02 mm.

## Summary

| | exact | grid | total |
|---|---|---|---|
| instances | 88 | 9 | 97 |
| shapes | 22 | 8 | 30 |

Primitives 118, segments 1293, bricks 87093. Grid data 62.59 MB (budget 64.0 MB); sdf.bin 63.32 MB.

Accuracy (|sdf| of the written library (sdfeval.py, float32 data) at true-surface points: BRepMesh vertices (deflection 0.005 mm, <=20000) + UV-sampled face points (area weighted, >=2 per face)): global max 0.173965 mm; exact shapes max 0.00085 mm; grid shapes max 0.173965 mm.

## Timing (s)

read 7.7 | instance 14.2 | groups 176.9 | exact 0.7 | grid 21.8 | write 5.6 | verify 20.3 | total 247.2

## Shapes

| id | name | inst | kind | method | prims/segs or h/bricks/KB | max err | rms err | inst err | time |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 10000116833-10-22-2020_defeature | 1 | grid | grid | h 0.3478 / 53539 / 39866 | 0.173965 | 0.026141 | 0.173965 | 303.5 |
| 1 | 10000048171-10-22-2020 | 1 | exact | csg:revolve-15 | 16 / 173 | 4e-06 | 1e-06 | 4e-06 | 53.9 |
| 2 | 20-4151-10-22-2020 | 1 | exact | csg:revolve-18 | 19 / 309 | 0.00085 | 3.2e-05 | 0.000747 | 99.2 |
| 3 | 20-4153-10-22-2020 | 1 | exact | csg:revolve-17 | 18 / 161 | 2e-06 | 0.0 | 2e-06 | 67.4 |
| 4 | 10000116928-10-22-2020 | 1 | exact | extrude | 1 / 8 | 7e-06 | 1e-06 | 6e-06 | 0.6 |
| 5 | 10000117391-10-22-2020 | 1 | grid | grid | h 0.3478 / 12925 / 9305 | 0.124548 | 0.024691 | 0.127326 | 0.1 |
| 6 | 10000117266-10-22-2020 | 1 | grid | grid | h 0.3478 / 11362 / 8178 | 0.139953 | 0.037209 | 0.139953 | 9.9 |
| 7 | 10000116865-10-22-2020 | 1 | exact | csg:roundbox-1 | 2 / 8 | 3e-06 | 1e-06 | 3e-06 | 0.9 |
| 8 | 40-16372-10-22-2020 | 6 | exact | csg:revolve-1 | 2 / 17 | 2e-06 | 0.0 | 2e-06 | 1.4 |
| 9 | 40-1980-10-22-2020 | 12 | exact | csg:revolve-1 | 2 / 16 | 1e-06 | 0.0 | 1e-06 | 1.1 |
| 10 | 40-1697-10-22-2020 | 8 | exact | csg:revolve-7 | 8 / 55 | 1e-06 | 0.0 | 1e-06 | 0.9 |
| 11 | 40-2000-10-22-2020_DEFAULT | 3 | exact | csg:revolve-1 | 2 / 19 | 6.9e-05 | 5e-06 | 6.4e-05 | 1.2 |
| 12 | 40-16385-10-22-2020 | 4 | exact | csg:revolve-1 | 2 / 17 | 1e-06 | 0.0 | 1e-06 | 1.5 |
| 13 | 40-1609-10-22-2020_40-0158 | 18 | exact | csg:revolve-7 | 8 / 55 | 0.0 | 0.0 | 0.0 | 1.2 |
| 14 | 10000096150-10-22-2020 | 18 | exact | revolve | 1 / 4 | 0.0 | 0.0 | 0.0 | 0.6 |
| 15 | 58-0306-10-22-2020 | 1 | exact | csg:extrude-2 | 3 / 19 | 3.8e-05 | 2e-06 | 2e-06 | 0.8 |
| 16 | 58-16752-10-22-2020 | 1 | grid | grid | h 0.3478 / 516 / 373 | 0.157941 | 0.049553 | 0.157941 | 20.2 |
| 17 | 10000098900-10-22-2020#0 | 2 | exact | csg:revolve-1 | 2 / 23 | 1e-06 | 0.0 | 1e-06 | 1.0 |
| 18 | 10000098900-10-22-2020#1 | 2 | exact | csg:extrude-1 | 2 / 16 | 0.0 | 0.0 | 0.0 | 0.6 |
| 19 | 10000097807-10-22-2020_50635K379 | 1 | exact | csg:revolve-5 | 6 / 58 | 0.000149 | 9e-06 | 0.000105 | 7.3 |
| 20 | 58-1627-10-22-2020 | 1 | exact | csg:revolve-1 | 2 / 15 | 0.0 | 0.0 | 0.0 | 0.9 |
| 21 | 58-16706-10-22-2020 | 2 | exact | csg:extrude-4 | 5 / 111 | 1e-06 | 0.0 | 0.0 | 2.4 |
| 22 | 10000116857-10-22-2020 | 1 | exact | csg:extrude-5 | 6 / 44 | 1e-05 | 2e-06 | 1e-05 | 1.0 |
| 23 | 10000118450-10-22-2020 | 1 | exact | extrude | 2 / 20 | 0.0 | 0.0 | 0.0 | 0.7 |
| 24 | 40-1630-10-22-2020 | 2 | exact | csg:revolve-7 | 8 / 55 | 0.0 | 0.0 | 0.0 | 1.0 |
| 25 | 10000122046-10-22-2020#0 | 1 | grid | grid | h 0.3478 / 2950 / 2134 | 0.134395 | 0.047647 | 0.134395 | 11.9 |
| 26 | 10000122046-10-22-2020#1 | 1 | grid | grid | h 0.3478 / 2584 / 1871 | 0.12385 | 0.027352 | 0.127914 | 0.4 |
| 27 | 10000122046-10-22-2020#2 | 1 | exact | revolve | 1 / 90 | 2e-06 | 1e-06 | 2e-06 | 1.6 |
| 28 | 10000122046-10-22-2020#3 | 2 | grid | grid | h 0.1331 / 957 / 694 | 0.059823 | 0.010741 | 0.058284 | 15.5 |
| 29 | 10000122046-10-22-2020#5 | 1 | grid | grid | h 0.3478 / 2260 / 1673 | 0.109493 | 0.01574 | 0.106297 | 10.2 |

Grid shapes: why not exact, wall thickness, thin-wall check

- shape 0 10000116833-10-22-2020_defeature: wall 12.183 mm, h 0.3478; general: no (303.5s); check: n_surf 8889, surf_max 0.17396520309965557, surf_rms 0.029908285569004826, surf_p99 0.09895998101518848, surf_uv_max 0.11093654289124341, surf_uv_p99 0.04329971901564686, wall_n 4889, wall_neg_frac 0.9995909183882185, wall_n_deep 4870, wall_neg_frac_deep 1.0, wall_n_thick 4870, wall_neg_frac_thick 1.0, wall_tlocal_p1 6.266702133020557, rt_n 8296, rt_max 0.09305960752055796, rt_rms 0.010086905253200974, rt_p99 0.04754342799243773, rt_sign_bad 0.0
- shape 5 10000117391-10-22-2020: wall 5.718 mm, h 0.3478; general: no (0.1s); check: n_surf 5628, surf_max 0.1273260077571891, surf_rms 0.024080209896589475, surf_p99 0.09134000832753462, surf_uv_max 0.08450505763844252, surf_uv_p99 0.023284444300772512, wall_n 4066, wall_neg_frac 0.999508116084604, wall_n_deep 4048, wall_neg_frac_deep 1.0, wall_n_thick 4048, wall_neg_frac_thick 1.0, wall_tlocal_p1 4.9431888969747195, rt_n 5238, rt_max 0.09015516650487748, rt_rms 0.009785781745454032, rt_p99 0.04878834327926458, rt_sign_bad 0.0
- shape 6 10000117266-10-22-2020: wall 6.08 mm, h 0.3478; general: no (9.9s); check: n_surf 4374, surf_max 0.13995321644087058, surf_rms 0.01972760380541031, surf_p99 0.09126643881671162, surf_uv_max 0.0844066405562179, surf_uv_p99 0.013409818960206807, wall_n 4002, wall_neg_frac 0.9997501249375312, wall_n_deep 3990, wall_neg_frac_deep 1.0, wall_n_thick 3990, wall_neg_frac_thick 1.0, wall_tlocal_p1 5.352183132967151, rt_n 4086, rt_max 0.09461750536979466, rt_rms 0.007248304723828662, rt_p99 0.03068147968717965, rt_sign_bad 0.0
- shape 16 58-16752-10-22-2020: wall 1.798 mm, h 0.3478; general: no (8.0s); sheet: no (12.2s); check: n_surf 4725, surf_max 0.15794085775494154, surf_rms 0.03140588543455963, surf_p99 0.10364127669330542, surf_uv_max 0.10794027829072927, surf_uv_p99 0.0732130438218927, wall_n 4011, wall_neg_frac 0.9985041136873598, wall_n_deep 3942, wall_neg_frac_deep 1.0, wall_n_thick 3941, wall_neg_frac_thick 1.0, wall_tlocal_p1 1.7287157805768616, rt_n 4513, rt_max 0.16126722851602882, rt_rms 0.018612183886436744, rt_p99 0.0832681006844055, rt_sign_bad 0.0
- shape 25 10000122046-10-22-2020#0: wall 1.957 mm, h 0.3478; general: no (11.9s); check: n_surf 5173, surf_max 0.13439521579537883, surf_rms 0.03653221289240326, surf_p99 0.1096767878434985, surf_uv_max 0.10835367893952394, surf_uv_p99 0.0545080995900715, wall_n 4005, wall_neg_frac 0.9995006242197253, wall_n_deep 3951, wall_neg_frac_deep 1.0, wall_n_thick 3928, wall_neg_frac_thick 1.0, wall_tlocal_p1 1.2823343666402465, rt_n 4861, rt_max 0.1702828317279941, rt_rms 0.015178369916849569, rt_p99 0.07362256659954856, rt_sign_bad 0.0
- shape 26 10000122046-10-22-2020#1: wall 1.623 mm, h 0.3478; general: no (0.4s); check: n_surf 6700, surf_max 0.1279143416681891, surf_rms 0.03193657179118229, surf_p99 0.10640747647015034, surf_uv_max 0.09972515858736819, surf_uv_p99 0.061595825043808734, wall_n 4122, wall_neg_frac 0.9992721979621543, wall_n_deep 4063, wall_neg_frac_deep 1.0, wall_n_thick 4032, wall_neg_frac_thick 1.0, wall_tlocal_p1 0.8828204907981522, rt_n 6308, rt_max 0.16121632590875062, rt_rms 0.015920783847476364, rt_p99 0.07447960712171171, rt_sign_bad 0.0
- shape 28 10000122046-10-22-2020#3: wall 0.293 mm, h 0.1331; general: no (0.3s); sheet: no (15.2s); check: n_surf 6563, surf_max 0.05959766784788861, surf_rms 0.01535899401726998, surf_p99 0.03246755220649788, surf_uv_max 0.05579964522861565, surf_uv_p99 0.027853669151945364, wall_n 4011, wall_neg_frac 0.9975068561455996, wall_n_deep 3993, wall_neg_frac_deep 1.0, wall_n_thick 3896, wall_neg_frac_thick 1.0, wall_tlocal_p1 0.2407413940727343, rt_n 6245, rt_max 0.05587607012993093, rt_rms 0.009347821143272332, rt_p99 0.04174132906375871, rt_sign_bad 0.0
- shape 29 10000122046-10-22-2020#5: wall 1.337 mm, h 0.3478; general: no (10.2s); check: n_surf 5162, surf_max 0.10644594410822311, surf_rms 0.017128883830487298, surf_p99 0.08576962297385148, surf_uv_max 0.09250023427126357, surf_uv_p99 0.03607772486729247, wall_n 4005, wall_neg_frac 0.9935081148564294, wall_n_deep 3971, wall_neg_frac_deep 0.998237219843868, wall_n_thick 3924, wall_neg_frac_thick 1.0, wall_tlocal_p1 0.5806849916783935, rt_n 4825, rt_max 0.13296173414421886, rt_rms 0.01110568567809792, rt_p99 0.057651352596965834, rt_sign_bad 0.00023218017181332715

## Bounding boxes

Model (STEP Bnd_Box optimal vs library surface along the same line):

| axis | side | part | STEP | library | error |
|---|---|---|---|---|---|
| X | - | 20-4151-10-22-2020 | -95.25 | -95.25 | -0.0 |
| X | + | 10000122046-10-22-2020#5 | 76.962 | 76.9577 | -0.0043 |
| Y | - | 10000118450-10-22-2020 | -132.715 | -132.715 | 0.0 |
| Y | + | 58-0306-10-22-2020 | 128.6842 | 128.6841 | -0.0 |
| Z | - | 40-1980-10-22-2020 | -98.6028 | -98.6028 | -0.0 |
| Z | + | 40-1609-10-22-2020_40-0158 | 280.541 | 280.541 | -0.0 |

Largest parts (dimensions):

| part | kind | axis | STEP | library | error |
|---|---|---|---|---|---|
| 10000116857-10-22-2020 | exact | X | 139.7 | 139.7 | -1e-05 |
| 10000116857-10-22-2020 | exact | Y | 217.932 | 217.932 | 0.0 |
| 10000116857-10-22-2020 | exact | Z | 170.2003 | 170.2003 | -0.0 |
| 10000116833-10-22-2020_defeatu | grid | X | 114.3 | 114.2915 | -0.00848 |
| 10000116833-10-22-2020_defeatu | grid | Y | 215.9 | 215.8985 | -0.00153 |
| 10000116833-10-22-2020_defeatu | grid | Z | 177.8 | 177.7904 | -0.00957 |
| 20-4151-10-22-2020 | exact | X | 38.1 | 38.1 | -0.0 |
| 20-4151-10-22-2020 | exact | Y | 170.18 | 170.18 | -1e-05 |
| 20-4151-10-22-2020 | exact | Z | 170.18 | 170.18 | -1e-05 |
| 10000048171-10-22-2020 | exact | X | 105.7402 | 105.7402 | -0.0 |
| 10000048171-10-22-2020 | exact | Y | 90.17 | 90.17 | -0.0 |
| 10000048171-10-22-2020 | exact | Z | 90.17 | 90.17 | -0.0 |
| 20-4153-10-22-2020 | exact | X | 13.716 | 13.716 | -0.0 |
| 20-4153-10-22-2020 | exact | Y | 167.132 | 167.132 | -0.0 |
| 20-4153-10-22-2020 | exact | Z | 167.132 | 167.132 | -0.0 |

## Kinematics (links / joints)

Files: kinematics.json, kinematics.urdf. Link frames coincide with the STEP frame at all joints 0.

- link 0 **frame** (parent -1): fixed, 80 instances
- link 1 **platter-A** (parent 0): rotary, 17 instances, origin [0.0, 0.0, 0.0] dir [-1.0, 0.0, 0.0], range [-360, 360] — note: origin/dir must be refined by the converter: fit the platter (20-4151) cylinder axis exactly from its B-rep and use that

| joint | type | fit method | residual mm | residual deg | angle to config hint deg |
|---|---|---|---|---|---|
| platter-A_joint | continuous | revolute: coaxial 58 cone, 48 cylinder, 22 torus faces (area 76841 mm2, max radius 85.090 mm) | 2.42e-14 | 0 | 0 |

Link **platter-A** members (17): 10000048171-10-22-2020 [1], 20-4151-10-22-2020 [2], 20-4153-10-22-2020 [3], 40-16372-10-22-2020 [8], 40-16372-10-22-2020 [9], 40-16372-10-22-2020 [10], 40-16372-10-22-2020 [11], 40-16372-10-22-2020 [12], 40-16372-10-22-2020 [13], 40-1697-10-22-2020 [16], 40-1697-10-22-2020 [17], 40-1697-10-22-2020 [18], 40-1697-10-22-2020 [19], 40-1697-10-22-2020 [20], 40-1697-10-22-2020 [21], 40-1697-10-22-2020 [22], 40-1697-10-22-2020 [30]

## Materials

haas-gray-paint: 7, machined-steel: 2, machined-steel-dark: 1, black-oxide: 72, brass: 9, anodized-black: 6

Assignment source: config rule: 96, STEP color: 1

## Known issues

- none detected

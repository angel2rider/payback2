(module
 (type $0 (func (param i64 i64 i64 i64 i64 i64 i64 i64) (result i64)))
 (global $global$0 (mut i64) (i64.const 0))
 (global $global$1 (mut i64) (i64.const 0))
 (global $global$2 (mut i64) (i64.const 0))
 (global $global$3 (mut i64) (i64.const 0))
 (global $global$4 (mut i64) (i64.const 0))
 (global $global$5 (mut i64) (i64.const 0))
 (global $global$6 (mut i64) (i64.const 0))
 (global $global$7 (mut i64) (i64.const 0))
 (global $global$8 (mut i64) (i64.const 0))
 (global $global$9 (mut i64) (i64.const 0))
 (global $global$10 (mut i64) (i64.const 0))
 (global $global$11 (mut i64) (i64.const 0))
 (global $global$12 (mut i64) (i64.const 0))
 (global $global$13 (mut i64) (i64.const 0))
 (global $global$14 (mut i64) (i64.const 0))
 (global $global$15 (mut i64) (i64.const 0))
 (global $global$16 (mut i64) (i64.const 0))
 (global $global$17 (mut i64) (i64.const 0))
 (global $global$18 (mut i64) (i64.const 0))
 (global $global$19 (mut i64) (i64.const 0))
 (global $global$20 (mut i64) (i64.const 0))
 (global $global$21 (mut i64) (i64.const 0))
 (global $global$22 (mut i64) (i64.const 0))
 (global $global$23 (mut i64) (i64.const 0))
 (global $global$24 (mut i64) (i64.const 0))
 (global $global$25 (mut i64) (i64.const 0))
 (global $global$26 (mut i64) (i64.const 0))
 (global $global$27 (mut i64) (i64.const 0))
 (global $global$28 (mut i64) (i64.const 0))
 (global $global$29 (mut i64) (i64.const 0))
 (global $global$30 (mut i64) (i64.const 0))
 (global $global$31 (mut i64) (i64.const 0))
 (global $global$32 (mut i64) (i64.const 0))
 (global $global$33 (mut i64) (i64.const 0))
 (global $global$34 (mut i64) (i64.const 0))
 (global $global$35 (mut i64) (i64.const 0))
 (memory $0 6144)
 (export "run" (func $0))
 (export "memory" (memory $0))
 (export "g0" (global $global$0))
 (export "g1" (global $global$1))
 (export "g2" (global $global$2))
 (export "g3" (global $global$3))
 (export "g4" (global $global$4))
 (export "g5" (global $global$5))
 (export "g6" (global $global$6))
 (export "g7" (global $global$7))
 (export "g8" (global $global$8))
 (export "g9" (global $global$9))
 (export "g10" (global $global$10))
 (export "g11" (global $global$11))
 (export "g12" (global $global$12))
 (export "g13" (global $global$13))
 (export "g14" (global $global$14))
 (export "g15" (global $global$15))
 (export "g16" (global $global$16))
 (export "g17" (global $global$17))
 (export "g18" (global $global$18))
 (export "g19" (global $global$19))
 (export "g20" (global $global$20))
 (export "g21" (global $global$21))
 (export "g22" (global $global$22))
 (export "g23" (global $global$23))
 (export "g24" (global $global$24))
 (export "g25" (global $global$25))
 (export "g26" (global $global$26))
 (export "g27" (global $global$27))
 (export "g28" (global $global$28))
 (export "g29" (global $global$29))
 (export "g30" (global $global$30))
 (export "g31" (global $global$31))
 (export "g32" (global $global$32))
 (export "g33" (global $global$33))
 (export "g34" (global $global$34))
 (export "g35" (global $global$35))
 (func $0 (param $0 i64) (param $1 i64) (param $2 i64) (param $3 i64) (param $4 i64) (param $5 i64) (param $6 i64) (param $7 i64) (result i64)
  (local $8 i64)
  (global.set $global$0
   (local.get $0)
  )
  (global.set $global$1
   (local.get $1)
  )
  (global.set $global$2
   (local.get $2)
  )
  (global.set $global$3
   (local.get $3)
  )
  (global.set $global$4
   (local.get $4)
  )
  (global.set $global$5
   (local.get $5)
  )
  (global.set $global$6
   (local.get $6)
  )
  (global.set $global$7
   (local.get $7)
  )
  (block $block
   (if
    (i64.eqz
     (global.get $global$19)
    )
    (then
     (br $block)
    )
   )
   (i32.store
    (i32.wrap_i64
     (global.get $global$19)
    )
    (i32.wrap_i64
     (global.get $global$20)
    )
   )
  )
  (global.set $global$20
   (i64.load
    (i32.wrap_i64
     (i64.add
      (global.get $global$31)
      (i64.const 16)
     )
    )
   )
  )
  (global.set $global$19
   (i64.load
    (i32.wrap_i64
     (i64.add
      (global.get $global$31)
      (i64.const 24)
     )
    )
   )
  )
  (global.set $global$29
   (i64.load
    (i32.wrap_i64
     (i64.add
      (global.get $global$31)
      (i64.const 0)
     )
    )
   )
  )
  (global.set $global$30
   (i64.load
    (i32.wrap_i64
     (i64.add
      (global.get $global$31)
      (i64.const 8)
     )
    )
   )
  )
  (global.set $global$31
   (i64.add
    (global.get $global$31)
    (i64.const 32)
   )
  )
  (global.set $global$0
   (global.get $global$20)
  )
  (global.get $global$0)
 )
)

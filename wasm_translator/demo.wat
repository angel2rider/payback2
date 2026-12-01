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
 (memory $0 6144)
 (export "run" (func $0))
 (export "memory" (memory $0))
 (func $0 (param $0 i64) (param $1 i64) (param $2 i64) (param $3 i64) (param $4 i64) (param $5 i64) (param $6 i64) (param $7 i64) (result i64)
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
  (i32.store
   (i32.wrap_i64
    (i64.add
     (global.get $global$2)
     (i64.const 24)
    )
   )
   (i32.wrap_i64
    (global.get $global$8)
   )
  )
  (global.set $global$8
   (i64.extend_i32_u
    (i32.load
     (i32.wrap_i64
      (i64.add
       (global.get $global$0)
       (i64.const 29)
      )
     )
    )
   )
  )
  (global.set $global$8
   (i64.extend_i32_u
    (i32.or
     (i32.or
      (i32.or
       (i32.and
        (i32.wrap_i64
         (global.get $global$8)
        )
        (i32.const 255)
       )
       (i32.shl
        (i32.and
         (i32.shr_u
          (i32.wrap_i64
           (global.get $global$8)
          )
          (i32.const 8)
         )
         (i32.const 255)
        )
        (i32.const 8)
       )
      )
      (i32.shl
       (i32.and
        (i32.shr_u
         (i32.wrap_i64
          (global.get $global$8)
         )
         (i32.const 16)
        )
        (i32.const 255)
       )
       (i32.const 16)
      )
     )
     (i32.shl
      (i32.and
       (i32.shr_u
        (i32.wrap_i64
         (global.get $global$8)
        )
        (i32.const 24)
       )
       (i32.const 255)
      )
      (i32.const 24)
     )
    )
   )
  )
  (i32.store
   (i32.wrap_i64
    (i64.add
     (global.get $global$2)
     (i64.const 28)
    )
   )
   (i32.wrap_i64
    (global.get $global$8)
   )
  )
  (global.set $global$8
   (i64.extend_i32_u
    (i32.const 1)
   )
  )
  (global.set $global$0
   (global.get $global$8)
  )
  (global.get $global$0)
 )
)

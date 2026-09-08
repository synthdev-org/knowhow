use std::collections::HashMap;

fn helper(x: i32) -> i32 {
    x * 2
}

struct Calculator {
    value: i32,
}

impl Calculator {
    fn add(&self, a: i32, b: i32) -> i32 {
        a + b
    }

    fn add_and_double(&self, a: i32, b: i32) -> i32 {
        let sum = self.add(a, b);
        helper(sum)
    }
}

trait Shape {
    fn area(&self) -> f64;
}

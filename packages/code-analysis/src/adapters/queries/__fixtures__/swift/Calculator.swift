import Foundation

func helper(_ x: Int) -> Int {
    return x * 2
}

class Calculator {
    func add(a: Int, b: Int) -> Int {
        return a + b
    }

    func addAndDouble(a: Int, b: Int) -> Int {
        let sum = add(a: a, b: b)
        return helper(sum)
    }
}

struct Point {
    var x: Int
}

protocol Shape {
    func area() -> Double
}

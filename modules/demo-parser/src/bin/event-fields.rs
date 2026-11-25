// Diagnostic: print every game event descriptor and its field names.
use source2_demo::prelude::*;
use source2_demo::proto::CSvcMsgGameEventList;
use std::cell::RefCell;
use std::rc::Rc;

thread_local! {
    static LINES: RefCell<Vec<String>> = RefCell::new(Vec::new());
}

#[derive(Default)]
struct Fields;
#[observer]
impl Fields {
    #[on_message]
    fn on_list(&mut self, _ctx: &Context, msg: CSvcMsgGameEventList) -> ObserverResult {
        LINES.with(|l| {
            let mut l = l.borrow_mut();
            for d in &msg.descriptors {
                if let Some(name) = &d.name {
                    let keys: Vec<String> = d.keys.iter()
                        .filter_map(|k| k.name.clone())
                        .collect();
                    l.push(format!("{}: {}", name, keys.join(", ")));
                }
            }
        });
        Ok(())
    }
}
fn main() {
    let path = std::env::args().nth(1).expect("usage: event-fields <demo>");
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let obs: Rc<RefCell<Fields>> = parser.register_observer::<Fields>();
    let _ = parser.run_to_end();
    drop(obs);
    LINES.with(|l| {
        for line in l.borrow().iter() {
            println!("{}", line);
        }
    });
}
